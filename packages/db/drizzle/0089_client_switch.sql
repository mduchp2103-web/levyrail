ALTER TABLE "auth_events" DROP CONSTRAINT "auth_events_kind_known";--> statement-breakpoint
ALTER TABLE "auth_events" DROP CONSTRAINT "auth_events_kind_refs";--> statement-breakpoint
ALTER TABLE "auth_events" ADD CONSTRAINT "auth_events_kind_known" CHECK ("auth_events"."kind" IN ('account_created', 'signed_in', 'signed_out', 'api_key_created', 'api_key_revoked', 'account_locked', 'account_unlocked', 'receipt_published', 'receipt_withdrawn', 'client_added', 'session_client_switched'));--> statement-breakpoint
ALTER TABLE "auth_events" ADD CONSTRAINT "auth_events_kind_refs" CHECK (("auth_events"."kind" NOT IN ('signed_in', 'signed_out', 'client_added', 'session_client_switched') OR "auth_events"."user_id" IS NOT NULL) AND ("auth_events"."kind" NOT IN ('api_key_created', 'api_key_revoked') OR "auth_events"."api_key_id" IS NOT NULL));
--> statement-breakpoint
-- Hand-written from here (ADR-005 §12, ADR-005a §8; spec docs/debut/f3b-f5-db-interfaces-spec.md
-- Part A; interface #278 7558581895).
-- An agency chooses its client by replacing its session with one bound to another client org of
-- the same account. Every function takes the SESSION (id and hash of its secret) and resolves
-- the person from it: none takes a person, an org of the caller or an e-mail address.
-- * list_session_clients: a read, for levyrail_app (it reads sibling orgs' users and the
--   sessions row, which the tenant role cannot).
-- * switch_session_client, add_client_org: create a credential or provision an org, so
--   levyrail_auth only (ADR-005a §8); levyrail_app has no EXECUTE.
-- "A client the session may choose" is one rule, written once:
CREATE FUNCTION session_client_targets(p_person uuid, p_org uuid)
RETURNS TABLE (org_id uuid, user_id uuid, name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  -- The client orgs (kind seller) of the account of p_org where p_person has a user.
  SELECT o.id, u.id, o.name
    FROM public.organizations cur
    JOIN public.organizations o ON o.parent_org_id = cur.parent_org_id AND o.kind = 'seller'
    JOIN public.users u ON u.org_id = o.id AND u.person_id = p_person
   WHERE cur.id = p_org;
$$;
--> statement-breakpoint
-- The clients of the session, ordered by name then id. One row with a status and no client when
-- the session cannot list: `invalid_session` (unknown id or secret, revoked, expired, person
-- deleted) or `locked` (its org is locked, ADR-005 §2.4). Otherwise one `ok` row per client.
CREATE FUNCTION list_session_clients(p_session uuid, p_secret_hash text)
RETURNS TABLE (status text, org_id uuid, name text, current boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  s public.sessions%ROWTYPE;
BEGIN
  SELECT x.* INTO s FROM public.sessions x WHERE x.id = p_session AND x.secret_hash = p_secret_hash;
  IF NOT FOUND OR s.revoked_at IS NOT NULL OR s.expires_at <= clock_timestamp()
     OR EXISTS (SELECT 1 FROM public.people p WHERE p.id = s.person_id AND p.deleted_at IS NOT NULL) THEN
    RETURN QUERY SELECT 'invalid_session'::text, NULL::uuid, NULL::text, NULL::boolean;
    RETURN;
  END IF;
  IF public.org_locked(s.org_id) THEN
    RETURN QUERY SELECT 'locked'::text, NULL::uuid, NULL::text, NULL::boolean;
    RETURN;
  END IF;
  RETURN QUERY
    SELECT 'ok'::text, t.org_id, t.name, t.org_id = s.org_id
      FROM public.session_client_targets(s.person_id, s.org_id) t
     ORDER BY t.name, t.org_id;
END
$$;
--> statement-breakpoint
-- ADR-005 §12 items 3 to 7. One row comes back; `outcome` is
--   switched         the old session is revoked, the new one exists for the person's user in
--                    p_client with the OLD expires_at, and `session_client_switched` is
--                    appended in the client's org: one transaction (hard rule 3).
--   invalid_session  as above. Nothing is written.
--   locked           the session's org or the target is locked. Nothing is written.
--   not_found        p_client is not a client this session may choose: another account's, one
--                    where the person has no user, the account org, an unknown id. One lookup
--                    decides it, so the answers cannot be told apart. Nothing is written.
-- Switching to the session's own client is a switch like any other.
CREATE FUNCTION switch_session_client(p_session uuid, p_secret_hash text, p_client uuid,
  p_new_secret_hash text, p_ip_hmac text)
RETURNS TABLE (outcome text, session_id uuid, org_id uuid, user_id uuid, person_id uuid, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  s public.sessions%ROWTYPE;
  t timestamptz;
  v_org uuid;
  v_user uuid;
  v_new uuid := gen_random_uuid();
BEGIN
  IF (p_session IS NOT NULL AND p_client IS NOT NULL AND p_secret_hash ~ '^[0-9a-f]{64}$'
      AND p_new_secret_hash ~ '^[0-9a-f]{64}$' AND p_ip_hmac ~ '^[0-9a-f]{64}$'
      AND p_new_secret_hash <> p_secret_hash) IS NOT TRUE THEN
    RAISE EXCEPTION 'switch_session_client: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- The row lock: two switches of one session at once, and the second finds it revoked.
  SELECT x.* INTO s FROM public.sessions x
    WHERE x.id = p_session AND x.secret_hash = p_secret_hash FOR UPDATE;
  t := clock_timestamp();
  IF NOT FOUND OR s.revoked_at IS NOT NULL OR s.expires_at <= t
     OR EXISTS (SELECT 1 FROM public.people p WHERE p.id = s.person_id AND p.deleted_at IS NOT NULL) THEN
    RETURN QUERY SELECT 'invalid_session'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  IF public.org_locked(s.org_id) THEN
    RETURN QUERY SELECT 'locked'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  SELECT c.org_id, c.user_id INTO v_org, v_user
    FROM public.session_client_targets(s.person_id, s.org_id) c WHERE c.org_id = p_client;
  IF v_org IS NULL THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  IF public.org_locked(v_org) THEN
    RETURN QUERY SELECT 'locked'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  t := greatest(t, s.created_at);
  UPDATE public.sessions x SET revoked_at = t WHERE x.id = s.id;
  -- Not a renewal: the new session ends when the old one would have (ADR-005 §12 item 4).
  INSERT INTO public.sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
    VALUES (v_new, v_org, v_user, s.person_id, p_new_secret_hash, p_ip_hmac, t, s.expires_at);
  INSERT INTO public.auth_events (id, org_id, kind, user_id, occurred_at)
    VALUES (gen_random_uuid(), v_org, 'session_client_switched', v_user, t);
  RETURN QUERY SELECT 'switched'::text, v_new, v_org, v_user, s.person_id, s.expires_at;
END
$$;
--> statement-breakpoint
-- ADR-005 §12 items 9 and 10. One row comes back; `outcome` is
--   added            a client org of the session's account exists with exactly what sign-up
--                    makes for one (0072): the org, the person's user, the budget, the default
--                    policy, the agent, and `client_added`: one transaction. It does not switch.
--                    The idempotency row is written in the SAME transaction, so a lost answer
--                    can never leave an org without its key.
--   replayed         p_idempotency_key already added a client with the same p_fingerprint: that
--                    client's id and name come back and nothing is written, whatever the count
--                    is now (api-spec §1.6: a replay is answered before any business check).
--   idempotency_conflict  the key is in use with another fingerprint. Nothing is written.
--   limit_reached    the account has p_max_clients client orgs already (counted under a row
--                    lock on the account org, so two adds at once cannot both pass).
--   invalid_session, locked (the session's org or the account org)   as above.
-- Nothing is written unless `added`. The budget and the limit are the server's configuration.
-- The key is scoped to the ACCOUNT org and this route (item 9), not to the session's client: a
-- retry sent after a switch is a replay. Its row is idempotency_keys (org_id = the account,
-- path '/v1/clients', completed at once, 24 hours); it stores the new org's id only, so no
-- client name outlives an erasure there, and the replay reads the name from the org. The lock
-- on the account org serialises two calls with one key: the second finds the row.
CREATE FUNCTION add_client_org(p_session uuid, p_secret_hash text, p_name text, p_max_clients integer,
  p_budget_currency text, p_budget_limit_micros numeric, p_idempotency_key text, p_fingerprint text)
RETURNS TABLE (outcome text, org_id uuid, name text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  s public.sessions%ROWTYPE;
  t timestamptz;
  v_account uuid;
  v_display text;
  v_org uuid := gen_random_uuid();
  v_user uuid := gen_random_uuid();
  k public.idempotency_keys%ROWTYPE;
  v_prior uuid;
  v_prior_name text;
  -- The default policy of ADR-005 §2.2, and its RFC 8785 form (keys sorted) for the hash.
  c_policy CONSTANT jsonb := '{"schema":"levyrail.policy.v1","default":"REQUIRE_APPROVAL","rules":[]}';
  c_policy_jcs CONSTANT text := '{"default":"REQUIRE_APPROVAL","rules":[],"schema":"levyrail.policy.v1"}';
BEGIN
  IF (p_session IS NOT NULL AND p_secret_hash ~ '^[0-9a-f]{64}$'
      AND char_length(p_name) BETWEEN 1 AND 80 AND p_name !~ '[[:cntrl:]]' AND btrim(p_name) <> ''
      AND p_name IS NFC NORMALIZED
      AND p_max_clients BETWEEN 1 AND 1000
      AND p_budget_limit_micros >= 0 AND p_budget_limit_micros = trunc(p_budget_limit_micros)
      AND p_budget_limit_micros <= 9223372036854775807
      AND p_budget_currency ~ '^[A-Z]{3}$'
      AND p_idempotency_key ~ '^[ -~]{1,255}$' AND p_fingerprint ~ '^[0-9a-f]{64}$') IS NOT TRUE THEN
    RAISE EXCEPTION 'add_client_org: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT x.* INTO s FROM public.sessions x WHERE x.id = p_session AND x.secret_hash = p_secret_hash;
  t := clock_timestamp();
  IF NOT FOUND OR s.revoked_at IS NOT NULL OR s.expires_at <= t
     OR EXISTS (SELECT 1 FROM public.people p WHERE p.id = s.person_id AND p.deleted_at IS NOT NULL) THEN
    RETURN QUERY SELECT 'invalid_session'::text, NULL::uuid, NULL::text;
    RETURN;
  END IF;
  -- The account org, under its row lock: the count below is the count the insert sees.
  SELECT a.id INTO v_account
    FROM public.organizations cur JOIN public.organizations a ON a.id = cur.parent_org_id
   WHERE cur.id = s.org_id AND cur.kind = 'seller'
     FOR UPDATE OF a;
  IF v_account IS NULL THEN
    RAISE EXCEPTION 'add_client_org: the session''s org is not a client of an account'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF public.org_locked(s.org_id) OR public.org_locked(v_account) THEN
    RETURN QUERY SELECT 'locked'::text, NULL::uuid, NULL::text;
    RETURN;
  END IF;
  -- The key, before the count: a replay is not a second org and not a refusal at the cap.
  SELECT i.* INTO k FROM public.idempotency_keys i
    WHERE i.org_id = v_account AND i.key = p_idempotency_key;
  IF FOUND AND k.expires_at > t THEN
    -- The client that key made, if it is one this person may see (the rule of the list).
    SELECT c.org_id, c.name INTO v_prior, v_prior_name
      FROM public.session_client_targets(s.person_id, s.org_id) c
     WHERE k.method = 'POST' AND k.path = '/v1/clients' AND k.state = 'completed'
       AND k.fingerprint = p_fingerprint AND c.org_id::text = k.response_body ->> 'id';
    IF v_prior IS NULL THEN
      RETURN QUERY SELECT 'idempotency_conflict'::text, NULL::uuid, NULL::text;
    ELSE
      RETURN QUERY SELECT 'replayed'::text, v_prior, v_prior_name;
    END IF;
    RETURN;
  END IF;
  IF (SELECT count(*) FROM public.organizations o
       WHERE o.parent_org_id = v_account AND o.kind = 'seller') >= p_max_clients THEN
    RETURN QUERY SELECT 'limit_reached'::text, NULL::uuid, NULL::text;
    RETURN;
  END IF;
  SELECT u.display_name INTO v_display FROM public.users u WHERE u.id = s.user_id;
  INSERT INTO public.organizations (id, kind, parent_org_id, name)
    VALUES (v_org, 'seller', v_account, p_name);
  INSERT INTO public.users (id, org_id, display_name, person_id)
    VALUES (v_user, v_org, v_display, s.person_id);
  INSERT INTO public.budgets (id, org_id, currency, limit_micros, period)
    VALUES (gen_random_uuid(), v_org, p_budget_currency, p_budget_limit_micros, 'month');
  INSERT INTO public.policies (id, org_id, document, document_hash, created_by_user_id)
    VALUES (gen_random_uuid(), v_org, c_policy,
            encode(sha256(convert_to(c_policy_jcs, 'UTF8')), 'hex'), v_user);
  INSERT INTO public.action_agents (id, org_id, name)
    VALUES (gen_random_uuid(), v_org, 'sample-agent');
  INSERT INTO public.auth_events (id, org_id, kind, user_id, occurred_at)
    VALUES (gen_random_uuid(), v_org, 'client_added', v_user, t);
  -- An expired row of the key is taken over, as the buffer does everywhere (0011).
  DELETE FROM public.idempotency_keys i WHERE i.org_id = v_account AND i.key = p_idempotency_key;
  INSERT INTO public.idempotency_keys (org_id, key, method, path, fingerprint, state,
      response_status, response_body, created_at, expires_at)
    VALUES (v_account, p_idempotency_key, 'POST', '/v1/clients', p_fingerprint, 'completed',
      201, jsonb_build_object('id', v_org), t, t + interval '24 hours');
  RETURN QUERY SELECT 'added'::text, v_org, p_name;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION session_client_targets(uuid, uuid), list_session_clients(uuid, text),
  switch_session_client(uuid, text, uuid, text, text),
  add_client_org(uuid, text, text, integer, text, numeric, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION list_session_clients(uuid, text) TO levyrail_app;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION switch_session_client(uuid, text, uuid, text, text),
  add_client_org(uuid, text, text, integer, text, numeric, text, text) TO levyrail_auth;
