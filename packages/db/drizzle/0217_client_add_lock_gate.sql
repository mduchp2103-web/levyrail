-- F16-50 (low). set_account_lock listed an account's client orgs when it started and locked each;
-- a client added by a transaction still open then was not listed, and add_client_org had read the
-- account as unlocked, so the client stayed open under a locked account. The lock now takes the
-- account's gate before it lists the clients, and add_client_org takes that gate before
-- its own row lock and its lock check. Both bodies are otherwise those of 0058 and 0202 (the lines
-- marked 0206); grants stay (REPLACE).
CREATE OR REPLACE FUNCTION set_account_lock(p_account uuid, p_state text, p_actor_label text, p_reason text)
RETURNS SETOF public.kill_switches
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid;
  k text;
  locked boolean;
  r public.kill_switches%ROWTYPE;
  lock_seq bigint;
  prev public.kill_switches%ROWTYPE;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'account lock: set under READ COMMITTED only'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_account IS NULL OR NOT EXISTS (SELECT 1 FROM public.organizations g WHERE g.id = p_account) THEN
    RAISE EXCEPTION 'account lock: organization not found' USING ERRCODE = 'no_data_found';
  END IF;
  -- 0206 (F16-50): the account's own gate first, before its clients are listed. add_client_org
  -- takes the same gate before it reads the lock: a client added meanwhile is either
  -- committed before the list below is read (and locked with the others), or sees this lock.
  INSERT INTO public.kill_switch_locks (scope_key) VALUES ('org:' || p_account::text) ON CONFLICT DO NOTHING;
  INSERT INTO public.kill_switch_gates (scope_key) VALUES ('org:' || p_account::text) ON CONFLICT DO NOTHING;
  PERFORM 1 FROM public.kill_switch_gates g WHERE g.scope_key = 'org:' || p_account::text FOR UPDATE;
  FOR o IN SELECT g.id FROM public.organizations g
            WHERE g.id = p_account OR g.parent_org_id = p_account ORDER BY g.id LOOP
    k := 'org:' || o::text;
    INSERT INTO public.kill_switch_locks (scope_key) VALUES (k) ON CONFLICT DO NOTHING;
    INSERT INTO public.kill_switch_gates (scope_key) VALUES (k) ON CONFLICT DO NOTHING;
    PERFORM 1 FROM public.kill_switch_gates g WHERE g.scope_key = k FOR UPDATE;
    locked := public.org_locked(o);
    -- Reason and label are checked by apply_kill_switch; an org that needs no row is skipped
    -- only after one org was written or checked, so validate once up front as well.
    IF locked = (p_state = 'on') THEN
      IF NOT public.kill_switch_note_ok(p_reason, 500) OR NOT public.kill_switch_note_ok(p_actor_label, 200) THEN
        RAISE EXCEPTION 'account lock: a reason (1 to 500 characters) and an operator label (1 to 200) are required, not blank, no API key or long token'
          USING ERRCODE = 'check_violation';
      END IF;
      CONTINUE;
    END IF;
    -- 0045: the org-switch row written just before the lock row. Read before the "off" row, under
    -- the gate taken above, so no other setter of this org's switch can be in between.
    prev := NULL;
    IF p_state = 'off' THEN
      SELECT s.seq INTO lock_seq FROM public.kill_switches s
        WHERE s.scope = 'org' AND s.org_id = o ORDER BY s.seq DESC LIMIT 1;
      SELECT s.* INTO prev FROM public.kill_switches s
        WHERE s.scope = 'org' AND s.org_id = o AND s.seq < lock_seq ORDER BY s.seq DESC LIMIT 1;
    END IF;
    r := public.apply_kill_switch('org', o, NULL, p_state, 'operator', NULL, p_actor_label, p_reason);
    INSERT INTO public.auth_events (id, org_id, kind, occurred_at)
      VALUES (gen_random_uuid(), o,
              CASE p_state WHEN 'on' THEN 'account_locked' ELSE 'account_unlocked' END,
              clock_timestamp());
    RETURN NEXT r;
    -- 0045: the customer's own switch was on before the lock: it is on again, with their user and
    -- their reason, in this transaction (nobody else ever sees it off).
    -- The actor_kind test is defence in depth: today the row before a lock row is never an operator's
    -- "on" (a locked org is not locked again), and an operator's switch must never come back as a user's.
    IF p_state = 'off' AND prev.state = 'on' AND prev.actor_kind = 'user' THEN
      r := public.apply_kill_switch('org', o, NULL, 'on', 'user', prev.actor_user_id, NULL, prev.reason);
      RETURN NEXT r;
    END IF;
    -- 0058: an automatic switch that was on before the lock is on again too: only a person of
    -- the org turns it off (ADR-008 §2.5a), never an unlock.
    IF p_state = 'off' AND prev.state = 'on' AND prev.actor_kind = 'system' THEN
      r := public.apply_kill_switch('org', o, NULL, 'on', 'system', NULL, 'anomaly', prev.reason);
      RETURN NEXT r;
    END IF;
  END LOOP;
END
$$;
--> statement-breakpoint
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
  -- 0206 (F16-50): the account's lock gate before its row (FOR UPDATE, not SHARE: adds of one account
  -- already take turns on its row, and a waiting lock is not passed by a stream of shares) (set_account_lock holds the gate
  -- while its switch rows take a key share of that row): an account lock that has begun is waited
  -- for and seen by org_locked below; one that begins later waits for this insert and locks it.
  SELECT cur.parent_org_id INTO v_account FROM public.organizations cur
   WHERE cur.id = s.org_id AND cur.kind = 'seller';
  IF v_account IS NOT NULL THEN
    INSERT INTO public.kill_switch_gates (scope_key) VALUES ('org:' || v_account::text) ON CONFLICT DO NOTHING;
    PERFORM 1 FROM public.kill_switch_gates g WHERE g.scope_key = 'org:' || v_account::text FOR UPDATE;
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
