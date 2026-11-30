-- LEV-006, need-migration issue #191 point 4 and the session part of point 5 (ADR-005 §2.1–§2.3;
-- ADR-005a §2.1): the ONE sign-in function of the auth role. It consumes a magic-link token,
-- provisions the account when the address is new, and creates the session: one transaction, all
-- or nothing. No function takes a bare e-mail address: the address comes only from a consumed
-- token, so the auth role cannot sign in as a person it holds no link for.
--
-- Returns no row when the token is unknown, expired or already used, and when the person was
-- deleted (the caller answers 400 invalid_token; nothing is revealed).
-- Raises LRS01 (signup_throttled) when the IP has created its daily number of accounts: the
-- transaction rolls back, so the token is NOT consumed (ADR-005 §2.1).
--
-- The throttle counts in rate_limit_buckets (0029), class `signup`, one fixed UTC-day window per
-- IP HMAC: its row lock makes concurrent sign-ups from one IP queue, and a sign-up that fails
-- for any reason uncounts itself with the rollback. The class `signup` belongs to this function
-- alone: rate_limit_hit (below) refuses it, so the tenant role cannot use up an IP's sign-ups
-- (independent review of this migration; ADR-005a: the tenant role cannot affect sign-in).
-- READ COMMITTED only (as create_magic_link): under an older snapshot the "is this address
-- new?" answer could be stale.
CREATE FUNCTION sign_in_with_magic_link(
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
-- rate_limit_hit (0029, otherwise unchanged) refuses the class `signup`: those counters move
-- only inside sign_in_with_magic_link.
CREATE OR REPLACE FUNCTION rate_limit_hit(p_bucket text, p_window_seconds integer, p_max integer)
RETURNS TABLE(allowed boolean, max_hits integer, remaining integer, reset_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  t timestamptz := clock_timestamp();
  w timestamptz;
  n integer;
BEGIN
  IF p_bucket IS NULL OR p_window_seconds IS NULL OR p_max IS NULL
     OR p_window_seconds < 1 OR p_window_seconds > 86400 OR p_max < 1
     OR p_bucket LIKE 'signup:%' THEN
    RAISE EXCEPTION 'rate_limit_hit: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  w := to_timestamp(floor(extract(epoch FROM t) / p_window_seconds) * p_window_seconds);
  INSERT INTO public.rate_limit_buckets AS b (bucket, window_seconds, window_start, count)
    VALUES (p_bucket, p_window_seconds, w, 1)
    ON CONFLICT (bucket, window_seconds, window_start)
      DO UPDATE SET count = CASE WHEN b.count < 2147483647 THEN b.count + 1 ELSE b.count END
    RETURNING b.count INTO n;
  RETURN QUERY SELECT n <= p_max, p_max, greatest(p_max - n, 0),
                      w + make_interval(secs => p_window_seconds);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION sign_in_with_magic_link(text, text, text, interval, integer, numeric, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION sign_in_with_magic_link(text, text, text, interval, integer, numeric, text) TO levyrail_auth;
--> statement-breakpoint
-- consume_magic_link (0027) stays executable by the auth role for now: it only spends a token
-- (no session comes of it), and tests of 0027 call it. Revoking it is a follow-up once no route
-- uses it.
COMMENT ON FUNCTION sign_in_with_magic_link(text, text, text, interval, integer, numeric, text) IS
  'ADR-005a: the one sign-in function of levyrail_auth (token -> account if new -> session).';
