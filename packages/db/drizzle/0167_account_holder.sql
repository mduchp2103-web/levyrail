-- ADR-017 §2.5: `organizations.holder_person_id`, the person who holds an account. Only an account org
-- (kind `platform`) has one. First the lock, taken as 0131 does and for its reasons: each try is
-- NOWAIT, so no writer waits behind the migration; after 100 tries it stops ("busy": safe to rerun).
-- `people` is locked in the same try: the foreign key and the backfill need it, and a sign-in writes
-- `people` before `organizations`, so waiting for it while holding `organizations` would deadlock.
-- EXCLUSIVE also keeps out a session that has a person row locked. Reads of `people` go on.
DO $$
DECLARE
  tries integer := 0;
BEGIN
  LOOP
    BEGIN
      LOCK TABLE organizations IN ACCESS EXCLUSIVE MODE NOWAIT;
      LOCK TABLE people IN EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      tries := tries + 1;
      IF tries >= 100 THEN
        RAISE EXCEPTION 'account holder: organizations or people stayed busy for % tries; rerun later', tries
          USING ERRCODE = 'lock_not_available';
      END IF;
      PERFORM pg_sleep(0.05 + random() * 0.1);
    END;
  END LOOP;
END
$$;
--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "holder_person_id" uuid;
--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_holder_person_id_people_id_fk" FOREIGN KEY ("holder_person_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_holder_of_account" CHECK ("organizations"."holder_person_id" IS NULL OR "organizations"."kind" = 'platform');
--> statement-breakpoint
-- Backfill (§2.5): the one person who has users in the account's clients. More than one such person,
-- none, or a deleted one: it stays null, and the operator names the holder with set_account_holder.
UPDATE organizations a SET holder_person_id = x.person
  FROM (SELECT o.parent_org_id AS account, min(u.person_id::text)::uuid AS person
          FROM organizations o JOIN users u ON u.org_id = o.id
         WHERE o.kind = 'seller' AND o.parent_org_id IS NOT NULL AND u.person_id IS NOT NULL
         GROUP BY o.parent_org_id
        HAVING count(DISTINCT u.person_id) = 1) x
 WHERE a.id = x.account AND a.kind = 'platform'
   AND EXISTS (SELECT 1 FROM people p WHERE p.id = x.person AND p.deleted_at IS NULL);
--> statement-breakpoint
-- The table-owner guard of §2.1 for this column: the sign-in function, set_account_holder and
-- migrations. INVOKER on purpose (as 0131). An AFTER trigger with no column list: it sees the row as
-- stored, whatever a BEFORE trigger did, and leaves 0131's as the only BEFORE trigger.
CREATE FUNCTION guard_organizations_holder() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (TG_OP = 'INSERT' AND NEW.holder_person_id IS NOT NULL
      OR TG_OP = 'UPDATE' AND NEW.holder_person_id IS DISTINCT FROM OLD.holder_person_id)
     AND current_user IS DISTINCT FROM (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID)
     AND (SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) IS NOT TRUE THEN
    RAISE EXCEPTION 'organizations: holder_person_id is set only by the table owner'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER organizations_holder_guard AFTER INSERT OR UPDATE ON "organizations"
  FOR EACH ROW EXECUTE FUNCTION guard_organizations_holder();
--> statement-breakpoint
-- The operator's command, run as the table owner (no role is granted it): names or changes the holder
-- of an account. The person must be live and an active owner (§2.1) in one of the account's clients.
-- Its locks are in erase_account's order: the erasure gate, the person, the account org, then users.
CREATE FUNCTION set_account_holder(p_org uuid, p_person uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF p_org IS NULL OR NOT EXISTS (SELECT 1 FROM public.organizations a WHERE a.id = p_org AND a.kind = 'platform') THEN
    RAISE EXCEPTION 'set_account_holder: no such account org' USING ERRCODE = 'no_data_found';
  END IF;
  PERFORM public.erasure_pass(p_org);
  PERFORM 1 FROM public.people p WHERE p.id = p_person FOR SHARE;
  PERFORM 1 FROM public.organizations a WHERE a.id = p_org FOR NO KEY UPDATE;
  PERFORM 1 FROM public.users u
    JOIN public.organizations o ON o.id = u.org_id AND o.parent_org_id = p_org AND o.kind = 'seller'
    JOIN public.people p ON p.id = u.person_id AND p.deleted_at IS NULL
   WHERE u.person_id = p_person AND u.role = 'owner' FOR SHARE OF u;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'set_account_holder: the person is not an active owner in a client of this account'
      USING ERRCODE = 'check_violation';
  END IF;
  UPDATE public.organizations a SET holder_person_id = p_person WHERE a.id = p_org;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION guard_organizations_holder(), set_account_holder(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
-- The body of 0072 with one change: the account org is made with its holder. Grants stay (REPLACE).
CREATE OR REPLACE FUNCTION sign_in_with_magic_link(
  p_token_hash text,
  p_session_secret_hash text,
  p_ip_hmac text,
  p_session_ttl interval,
  p_signups_per_ip_day integer,
  p_budget_limit_micros numeric,
  p_budget_currency text,
  p_binding_hash text DEFAULT NULL
) RETURNS TABLE(session_id uuid, org_id uuid, user_id uuid, person_id uuid, created boolean,
                expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_email text;
  v_person uuid;
  v_deleted timestamptz;
  v_user uuid;
  v_org uuid;
  v_account uuid;
  v_created boolean := false;
  v_session uuid := gen_random_uuid();
  v_local text;
  v_allowed boolean;
  v_idp text;
  v_subject text;
  v_known uuid;
  v_linked uuid;
  t timestamptz;
  -- The default policy of ADR-005 §2.2, and its RFC 8785 form (keys sorted) for the hash.
  c_policy CONSTANT jsonb := '{"schema":"levyrail.policy.v1","default":"REQUIRE_APPROVAL","rules":[]}';
  c_policy_jcs CONSTANT text := '{"default":"REQUIRE_APPROVAL","rules":[],"schema":"levyrail.policy.v1"}';
BEGIN
  IF (p_token_hash ~ '^[0-9a-f]{64}$' AND p_session_secret_hash ~ '^[0-9a-f]{64}$'
      AND p_ip_hmac ~ '^[0-9a-f]{64}$'
      AND p_session_ttl > interval '0' AND p_session_ttl <= interval '8 hours'
      AND p_signups_per_ip_day BETWEEN 0 AND 100000
      AND p_budget_limit_micros >= 0 AND p_budget_limit_micros = trunc(p_budget_limit_micros)
      AND p_budget_limit_micros <= 9223372036854775807
      AND p_budget_currency ~ '^[A-Z]{3}$'
      AND (p_binding_hash IS NULL OR p_binding_hash ~ '^[0-9a-f]{64}$')) IS NOT TRUE THEN
    RAISE EXCEPTION 'sign_in_with_magic_link: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'sign_in_with_magic_link: run it in READ COMMITTED'
      USING ERRCODE = 'feature_not_supported';
  END IF;

  -- A token works once, also under concurrent calls (the statement of consume_magic_link).
  -- 0072 (ADR-011 §2.2): a token that carries a provider identity is found only by the browser of
  -- its callback. The comparison is part of this statement, so a call without the binding, or
  -- with another one, finds no row: nothing is consumed and nothing below runs.
  UPDATE public.magic_link_tokens m SET consumed_at = clock_timestamp()
    WHERE m.token_hash = p_token_hash AND m.consumed_at IS NULL AND m.expires_at > clock_timestamp()
      AND (m.identity_provider IS NULL OR m.binding_hash = p_binding_hash)
    RETURNING m.email, m.identity_provider, m.identity_subject INTO v_email, v_idp, v_subject;
  IF v_email IS NULL THEN
    RETURN;
  END IF;

  -- 0072 (ADR-011 §2.3 rule 1): a known identity is that person; the address the provider sent
  -- this time is not looked at.
  IF v_idp IS NOT NULL THEN
    UPDATE public.user_identities i SET last_used_at = greatest(i.last_used_at, clock_timestamp())
      WHERE i.provider = v_idp AND i.subject = v_subject
      RETURNING i.person_id INTO v_known;
  END IF;

  -- New address or known person. Two first sign-ins of one address at once: the second waits on
  -- the unique address here and then finds the person the first committed.
  IF v_known IS NULL THEN
    INSERT INTO public.people (id, email) VALUES (gen_random_uuid(), v_email)
      ON CONFLICT (email) DO NOTHING
      RETURNING id INTO v_person;
  END IF;

  IF v_person IS NOT NULL THEN
    v_created := true;
    IF p_signups_per_ip_day = 0 THEN
      v_allowed := false;
    ELSE
      INSERT INTO public.rate_limit_buckets AS b (bucket, window_seconds, window_start, count)
        VALUES ('signup:' || p_ip_hmac, 86400,
                to_timestamp(floor(extract(epoch FROM clock_timestamp()) / 86400) * 86400), 1)
        ON CONFLICT (bucket, window_seconds, window_start)
          DO UPDATE SET count = CASE WHEN b.count < 2147483647 THEN b.count + 1 ELSE b.count END
        RETURNING b.count <= p_signups_per_ip_day INTO v_allowed;
    END IF;
    IF v_allowed IS NOT TRUE THEN
      RAISE EXCEPTION 'signup_throttled: too many new accounts from this address today'
        USING ERRCODE = 'LRS01';
    END IF;
    v_local := left(split_part(v_email, '@', 1), 100);
    v_account := gen_random_uuid();
    v_org := gen_random_uuid();
    v_user := gen_random_uuid();
    -- ADR-017 §2.5: the account's holder is the person it is made for.
    INSERT INTO public.organizations (id, kind, parent_org_id, name, holder_person_id)
      VALUES (v_account, 'platform', NULL, v_local || '''s account', v_person);
    INSERT INTO public.organizations (id, kind, parent_org_id, name)
      VALUES (v_org, 'seller', v_account, 'Sample workspace');
    INSERT INTO public.users (id, org_id, display_name, person_id)
      VALUES (v_user, v_org, v_local, v_person);
    INSERT INTO public.budgets (id, org_id, currency, limit_micros, period)
      VALUES (gen_random_uuid(), v_org, p_budget_currency, p_budget_limit_micros, 'month');
    -- (A login role that is a member of both levyrail_auth and levyrail_app is refused here by
    -- check_policy_own_org, with the row-level-security error: ADR-005a §2.4 forbids that role.)
    INSERT INTO public.policies (id, org_id, document, document_hash, created_by_user_id)
      VALUES (gen_random_uuid(), v_org, c_policy,
              encode(sha256(convert_to(c_policy_jcs, 'UTF8')), 'hex'), v_user);
    INSERT INTO public.action_agents (id, org_id, name)
      VALUES (gen_random_uuid(), v_org, 'sample-agent');
    INSERT INTO public.auth_events (id, org_id, kind, user_id, occurred_at)
      VALUES (gen_random_uuid(), v_org, 'account_created', v_user, clock_timestamp());
  ELSE
    IF v_known IS NOT NULL THEN
      SELECT p.id, p.deleted_at INTO v_person, v_deleted FROM public.people p WHERE p.id = v_known;
    ELSE
      SELECT p.id, p.deleted_at INTO v_person, v_deleted FROM public.people p WHERE p.email = v_email;
    END IF;
    IF v_person IS NULL OR v_deleted IS NOT NULL THEN
      RETURN;
    END IF;
    -- In the beta a person has exactly one user (ADR-005 §2.2); the oldest if there were more.
    SELECT u.id, u.org_id INTO v_user, v_org FROM public.users u
      WHERE u.person_id = v_person ORDER BY u.created_at, u.id LIMIT 1;
    IF v_user IS NULL THEN
      RAISE EXCEPTION 'sign_in_with_magic_link: the person has no user'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    -- 0043 (ADR-005 §2.1, §2.4): a locked account gets no session. Raised before anything is
    -- created; the exception rolls the statement back, so the token is NOT consumed (as LRS01).
    IF public.org_locked(v_org) THEN
      RAISE EXCEPTION 'account_locked: the account is locked' USING ERRCODE = 'LRS02';
    END IF;
  END IF;

  t := clock_timestamp();
  -- 0072 (ADR-011 §2.3 rules 2 and 3): link the new identity to the person of the verified
  -- address (found or just provisioned). A second subject of one provider for the person, or a
  -- subject that meanwhile became someone else's, raises LRS03: the statement rolls back, so no
  -- session, no account, and the token is NOT consumed. (A concurrent first sign-in of the same
  -- identity waits on the unique (provider, subject) here and then finds the same person.)
  IF v_idp IS NOT NULL AND v_known IS NULL THEN
    BEGIN
      INSERT INTO public.user_identities (id, person_id, provider, subject, created_at, last_used_at)
        VALUES (gen_random_uuid(), v_person, v_idp, v_subject, t, t)
        ON CONFLICT (provider, subject) DO NOTHING;
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'identity_conflict: the person has another identity of this provider'
        USING ERRCODE = 'LRS03';
    END;
    SELECT i.person_id INTO v_linked FROM public.user_identities i
      WHERE i.provider = v_idp AND i.subject = v_subject;
    IF v_linked IS DISTINCT FROM v_person THEN
      RAISE EXCEPTION 'identity_conflict: the identity belongs to another person'
        USING ERRCODE = 'LRS03';
    END IF;
  END IF;
  INSERT INTO public.sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
    VALUES (v_session, v_org, v_user, v_person, p_session_secret_hash, p_ip_hmac, t, t + p_session_ttl);
  INSERT INTO public.auth_events (id, org_id, kind, user_id, occurred_at)
    VALUES (gen_random_uuid(), v_org, 'signed_in', v_user, t);
  UPDATE public.people p SET last_sign_in_at = t WHERE p.id = v_person;
  RETURN QUERY SELECT v_session, v_org, v_user, v_person, v_created, t + p_session_ttl;
END
$$;
