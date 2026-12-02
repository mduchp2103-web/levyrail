-- LEV-006 / LEV-008, issue #516 and #191 point 9 (ADR-005 §2.1, §2.4; docs/lev-012/spec.md §5.3):
-- what reads the account lock of 0042.
-- * sign_in_with_magic_link (otherwise as 0035) raises LRS02 (account_locked) for a known person
--   whose org is locked. A new address has no org yet and cannot be locked.
--   The check takes no switch lock: a lock committed just after it does not stop this sign-in,
--   so "a locked org never has a new session" is NOT promised; every key and session lookup
--   reads the lock again, and that is what refuses the request.
-- * find_api_key returns `locked` (org_locked of the key's org), so a key lookup stays one call.
--   The return type changes, so it is dropped and created again with the same signature and the
--   same grant; it now pins pg_temp last as well.
-- * session_locked: a separate function, not a new column of resolve_session() (whose row is
--   pinned by a test; the precedent is session_email of 0032). Same credential as
--   resolve_session (the id AND the hash of the secret). NULL for anything that is not a session
--   (wrong hash, unknown id, null argument), so a guessed id learns nothing; an ended session of
--   a locked org still says true, which tells its holder nothing new.
CREATE OR REPLACE FUNCTION sign_in_with_magic_link(
  p_token_hash text,
  p_session_secret_hash text,
  p_ip_hmac text,
  p_session_ttl interval,
  p_signups_per_ip_day integer,
  p_budget_limit_micros numeric,
  p_budget_currency text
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
      AND p_budget_currency ~ '^[A-Z]{3}$') IS NOT TRUE THEN
    RAISE EXCEPTION 'sign_in_with_magic_link: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'sign_in_with_magic_link: run it in READ COMMITTED'
      USING ERRCODE = 'feature_not_supported';
  END IF;

  -- A token works once, also under concurrent calls (the statement of consume_magic_link).
  UPDATE public.magic_link_tokens m SET consumed_at = clock_timestamp()
    WHERE m.token_hash = p_token_hash AND m.consumed_at IS NULL AND m.expires_at > clock_timestamp()
    RETURNING m.email INTO v_email;
  IF v_email IS NULL THEN
    RETURN;
  END IF;

  -- New address or known person. Two first sign-ins of one address at once: the second waits on
  -- the unique address here and then finds the person the first committed.
  INSERT INTO public.people (id, email) VALUES (gen_random_uuid(), v_email)
    ON CONFLICT (email) DO NOTHING
    RETURNING id INTO v_person;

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
    INSERT INTO public.organizations (id, kind, parent_org_id, name)
      VALUES (v_account, 'platform', NULL, v_local || '''s account');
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
    SELECT p.id, p.deleted_at INTO v_person, v_deleted FROM public.people p WHERE p.email = v_email;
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
  INSERT INTO public.sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
    VALUES (v_session, v_org, v_user, v_person, p_session_secret_hash, p_ip_hmac, t, t + p_session_ttl);
  INSERT INTO public.auth_events (id, org_id, kind, user_id, occurred_at)
    VALUES (gen_random_uuid(), v_org, 'signed_in', v_user, t);
  UPDATE public.people p SET last_sign_in_at = t WHERE p.id = v_person;
  RETURN QUERY SELECT v_session, v_org, v_user, v_person, v_created, t + p_session_ttl;
END
$$;
--> statement-breakpoint
DROP FUNCTION find_api_key(text);
--> statement-breakpoint
CREATE FUNCTION find_api_key(p_prefix text)
RETURNS TABLE (id uuid, org_id uuid, secret_hash text, scopes text[], revoked_at timestamptz,
               agent_id uuid, user_id uuid, locked boolean)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT k.id, k.org_id, k.secret_hash, k.scopes, k.revoked_at, k.agent_id, k.user_id,
         public.org_locked(k.org_id)
  FROM public.api_keys k WHERE k.prefix = p_prefix
$$;
--> statement-breakpoint
CREATE FUNCTION session_locked(p_id uuid, p_secret_hash text) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT public.org_locked(s.org_id)
  FROM public.sessions s
  WHERE s.id = p_id AND s.secret_hash = p_secret_hash
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION find_api_key(text), session_locked(uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION find_api_key(text), session_locked(uuid, text) TO levyrail_app;
