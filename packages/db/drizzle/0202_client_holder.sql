-- ADR-017 §2.5: only the account's holder adds a client. The body of 0089 with that one check, after the
-- idempotency key (a repeat makes no org) and before the count. The role is the route's (§2.2). Grants
-- stay (REPLACE). The route already answers the new outcome with 403 not_account_holder.
CREATE OR REPLACE FUNCTION add_client_org(p_session uuid, p_secret_hash text, p_name text, p_max_clients integer,
  p_budget_currency text, p_budget_limit_micros numeric, p_idempotency_key text, p_fingerprint text)
RETURNS TABLE (outcome text, org_id uuid, name text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  s public.sessions%ROWTYPE;
  t timestamptz;
  v_account uuid;
  v_holder uuid;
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
  -- The account org, under its row lock: the count and the holder below are the ones the insert sees.
  SELECT a.id, a.holder_person_id INTO v_account, v_holder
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
  -- ADR-017 §2.5: the person holds the account. With no holder named, nobody may add a client.
  IF v_holder IS DISTINCT FROM s.person_id THEN
    RETURN QUERY SELECT 'not_account_holder'::text, NULL::uuid, NULL::text;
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
