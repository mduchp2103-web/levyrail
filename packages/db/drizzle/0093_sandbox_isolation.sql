-- ADR-014 §2.3, §2.5 (sandbox 2/3, second half). Hand-written; no table changes. Three function
-- bodies are copied whole and each gains one condition, marked "0093":
-- * issue_execution_token (body of 0076) and report_execution_result (body of 0080): the key must
--   be of the action's kind (sandbox or real) as well as of its agent. A key of the other kind
--   gets the same "action_not_found" as for an action that is not there, before anything is
--   read or written, so a replay of the other kind's token or report is refused too.
-- * offer_chat_approval (body of 0077): no chat prompt for a sandbox action.
CREATE OR REPLACE FUNCTION issue_execution_token(p_action uuid, p_token_id uuid, p_api_key uuid, p_kid text,
  p_token_hash text, p_expires_at timestamptz, p_idempotency_key text)
RETURNS TABLE (token_id uuid, action_id uuid, org_id uuid, snapshot_hash text, reservation_id uuid,
  kid text, issued_at timestamptz, expires_at timestamptz, redeemed_at timestamptz,
  revoked_at timestamptz, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org uuid := public.app_current_org_id();
  a public.actions%ROWTYPE;
  tok public.execution_tokens%ROWTYPE;
  hold public.cost_reservations%ROWTYPE;
  covering text;
  t timestamptz;
BEGIN
  IF org IS NULL THEN
    RAISE EXCEPTION 'action_not_found: no org in the session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO a FROM public.actions x WHERE x.id = p_action AND x.org_id = org FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (
       SELECT 1 FROM public.api_keys k
         WHERE k.id = p_api_key AND k.org_id = org AND k.agent_id = a.agent_id
           -- 0093 (ADR-014 §2.3): a key sees the actions of its own kind only.
           AND k.sandbox = a.sandbox
           AND k.user_id IS NULL AND k.revoked_at IS NULL
           -- 0076: an expired trial key is no key, as in find_api_key (0070).
           AND (k.expires_at IS NULL OR k.expires_at > statement_timestamp())) THEN
    RAISE EXCEPTION 'action_not_found: no such action' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO tok FROM public.execution_tokens x WHERE x.action_id = a.id;
  IF FOUND THEN
    IF tok.idempotency_key IS DISTINCT FROM p_idempotency_key THEN
      RAISE EXCEPTION 'token_already_issued: this action already has its token'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN QUERY SELECT tok.id, tok.action_id, tok.org_id, tok.snapshot_hash, tok.reservation_id,
      tok.kid, tok.issued_at, tok.expires_at, tok.redeemed_at, tok.revoked_at, true;
    RETURN;
  END IF;
  IF a.execution_mode <> 'delegated' THEN
    RAISE EXCEPTION 'action_not_executable: the action is managed' USING ERRCODE = 'check_violation';
  END IF;
  IF a.authorization_status <> 'AUTHORIZED' THEN
    RAISE EXCEPTION 'action_not_executable: authorization is %', a.authorization_status
      USING ERRCODE = 'check_violation';
  END IF;
  IF a.execution_status <> 'NOT_STARTED' THEN
    RAISE EXCEPTION 'action_not_executable: execution is %', a.execution_status
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM public.kill_switch_pass(a.org_id);
  covering := coalesce(public.kill_switch_covering(a.org_id, p_api_key),
                       public.kill_switch_covering(a.org_id, a.api_key_id));
  IF covering IS NOT NULL THEN
    RAISE EXCEPTION 'kill_switch_active: execution tokens are stopped (%)', covering
      USING ERRCODE = 'LRW01';
  END IF;
  -- One wall-clock instant, after the locks: the action and the token are judged against it.
  t := clock_timestamp();
  IF (a.expires_at > t) IS NOT TRUE THEN
    RAISE EXCEPTION 'action_not_executable: the action has expired' USING ERRCODE = 'check_violation';
  END IF;
  IF (p_expires_at = date_trunc('second', p_expires_at) AND p_expires_at > t
      AND p_expires_at <= t + interval '600 seconds') IS NOT TRUE THEN
    RAISE EXCEPTION 'token_lifetime: a token expires on a whole second, at most 600 s from now'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT cr.* INTO hold FROM public.cost_reservations cr
    JOIN public.model_operations o ON o.id = cr.operation_id
    WHERE o.action_id = a.id AND o.kind = 'action';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'action_not_executable: the action has no hold' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO public.execution_tokens (id, org_id, action_id, snapshot_hash, reservation_id,
      api_key_id, kid, token_hash, idempotency_key, issued_at, expires_at)
    VALUES (p_token_id, org, a.id, a.snapshot_hash, hold.id, p_api_key, p_kid, p_token_hash,
      p_idempotency_key, t, p_expires_at)
    RETURNING * INTO tok;
  INSERT INTO public.action_events (id, org_id, action_id, axis, from_status, to_status,
      actor_kind, source, occurred_at)
    VALUES (gen_random_uuid(), org, a.id, 'execution', 'NOT_STARTED', 'DISPATCHING',
      'system', 'token', tok.issued_at);
  PERFORM public.start_call(hold.operation_id);
  INSERT INTO public.jobs (id, org_id, kind, action_id, run_after)
    VALUES (gen_random_uuid(), org, 'token_expiry', a.id, p_expires_at);
  RETURN QUERY SELECT tok.id, tok.action_id, tok.org_id, tok.snapshot_hash, tok.reservation_id,
    tok.kid, tok.issued_at, tok.expires_at, tok.redeemed_at, tok.revoked_at, false;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION report_execution_result(p_action uuid, p_token_id uuid, p_token_hash text,
  p_api_key uuid, p_outcome text, p_external_action_id text, p_cost jsonb,
  p_idempotency_key text, p_fingerprint text, p_verify boolean DEFAULT false)
RETURNS TABLE (report_id uuid, action_id uuid, outcome text, cost_state text, usage_result jsonb,
  late boolean, reported_at timestamptz, execution_status text, replayed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  org uuid := public.app_current_org_id();
  a public.actions%ROWTYPE;
  tok public.execution_tokens%ROWTYPE;
  rep public.execution_reports%ROWTYPE;
  hold public.cost_reservations%ROWTYPE;
  state text;
  items jsonb;
  used jsonb := '[]'::jsonb;
  to_status text;
  new_id uuid := gen_random_uuid();
  held_tx boolean := false;
BEGIN
  IF org IS NULL THEN
    RAISE EXCEPTION 'action_not_found: no org in the session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO a FROM public.actions x WHERE x.id = p_action AND x.org_id = org FOR UPDATE;
  IF FOUND THEN
    SELECT * INTO tok FROM public.execution_tokens t
      WHERE t.id = p_token_id AND t.action_id = a.id AND t.token_hash = p_token_hash;
  END IF;
  IF NOT FOUND OR NOT EXISTS (
       SELECT 1 FROM public.api_keys k
         WHERE k.id = p_api_key AND k.org_id = org AND k.agent_id = a.agent_id
           -- 0093 (ADR-014 §2.3): a key sees the actions of its own kind only.
           AND k.sandbox = a.sandbox
           AND k.user_id IS NULL AND k.revoked_at IS NULL
           -- 0076: an expired trial key is no key, as in find_api_key (0070).
           AND (k.expires_at IS NULL OR k.expires_at > statement_timestamp())) THEN
    RAISE EXCEPTION 'action_not_found: no such action' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO rep FROM public.execution_reports r WHERE r.action_id = a.id;
  IF FOUND THEN
    IF rep.idempotency_key IS DISTINCT FROM p_idempotency_key THEN
      RAISE EXCEPTION 'result_already_reported: this action already has its report'
        USING ERRCODE = 'check_violation';
    END IF;
    IF rep.fingerprint IS DISTINCT FROM p_fingerprint THEN
      RAISE EXCEPTION 'idempotency_key_mismatch: this key was used with another report'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN QUERY SELECT rep.id, rep.action_id, rep.outcome, rep.cost_state, rep.usage_result,
      rep.late, rep.reported_at, a.execution_status, true;
    RETURN;
  END IF;
  state := CASE WHEN jsonb_typeof(p_cost) = 'object' AND jsonb_typeof(p_cost->'state') = 'string'
                THEN p_cost->>'state' END;
  items := p_cost->'items';
  IF p_outcome IS NULL OR p_outcome NOT IN ('succeeded', 'failed', 'unknown')
     OR state IS NULL OR state NOT IN ('reported', 'unknown')
     OR (state = 'reported' AND (items IS NULL OR jsonb_typeof(items) <> 'array'
                                 OR jsonb_array_length(items) > 50))
     OR (state = 'unknown' AND items IS NOT NULL)
     OR p_fingerprint IS NULL OR p_fingerprint !~ '^[0-9a-f]{64}$'
     OR btrim(coalesce(p_idempotency_key, '')) = '' OR length(p_idempotency_key) > 255
     OR (p_external_action_id IS NOT NULL
         AND (btrim(p_external_action_id) = '' OR length(p_external_action_id) > 255)) THEN
    RAISE EXCEPTION 'report_invalid: an outcome, a cost (reported with at most 50 items, or unknown), an idempotency key and a fingerprint are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT cr.* INTO hold FROM public.cost_reservations cr
    JOIN public.model_operations o ON o.id = cr.operation_id
    WHERE o.action_id = a.id AND o.kind = 'action';
  -- The cost first: what each item became is part of the stored answer.
  IF state = 'reported' THEN
    IF hold.status = 'PENDING' THEN
      SELECT coalesce(jsonb_agg(jsonb_build_object('provider', u.provider,
               'provider_request_id', u.provider_request_id, 'status', u.status) ORDER BY u.item), '[]'::jsonb)
        INTO used
        FROM public.record_reported_usage(hold.operation_id, items) u;
    ELSE
      SELECT coalesce(jsonb_agg(jsonb_build_object('provider', e->'provider',
               'provider_request_id', e->'provider_request_id', 'status', 'unsettled') ORDER BY n), '[]'::jsonb)
        INTO used
        FROM jsonb_array_elements(items) WITH ORDINALITY AS x(e, n);
      IF hold.id IS NOT NULL AND jsonb_array_length(items) > 0 THEN
        INSERT INTO public.cost_alerts (id, org_id, operation_id, kind, data)
          VALUES (gen_random_uuid(), org, hold.operation_id, 'unsettled_report',
            jsonb_build_object('report_id', new_id, 'hold', hold.status, 'items', items));
      END IF;
    END IF;
  END IF;
  -- reported_at, created_xact and late are the insert trigger's (the database clock).
  INSERT INTO public.execution_reports (id, org_id, action_id, token_id, api_key_id, outcome,
      external_action_id, cost_state, usage_result, late, idempotency_key, fingerprint, reported_at)
    VALUES (new_id, org, a.id, tok.id, p_api_key, p_outcome, p_external_action_id,
      state, used, false, p_idempotency_key, p_fingerprint, clock_timestamp())
    RETURNING * INTO rep;
  UPDATE public.execution_tokens SET redeemed_at = rep.reported_at WHERE id = tok.id;
  IF a.execution_status = 'DISPATCHING' THEN
    -- 0080 (ADR-009 §2.5 as amended 8/12/2026): a payment reported failed WITH a transaction
    -- may have left the wallet, so it is not a failure the database can act on.
    held_tx := a.type = 'x402.payment' AND p_outcome = 'failed' AND rep.external_action_id IS NOT NULL;
    to_status := CASE WHEN rep.late OR held_tx THEN 'UNKNOWN'
                      WHEN p_outcome = 'succeeded' THEN 'SUCCEEDED'
                      WHEN p_outcome = 'failed' THEN 'FAILED' ELSE 'UNKNOWN' END;
    INSERT INTO public.action_events (id, org_id, action_id, axis, from_status, to_status,
        actor_kind, source, reason, data, occurred_at)
      VALUES (gen_random_uuid(), org, a.id, 'execution', 'DISPATCHING', to_status, 'system', 'report',
        CASE WHEN rep.late THEN 'late_report' WHEN held_tx THEN 'failed_with_transaction' END,
        jsonb_build_object('report_id', rep.id, 'outcome', p_outcome), rep.reported_at);
    IF to_status = 'SUCCEEDED' AND p_verify IS TRUE THEN
      INSERT INTO public.jobs (id, org_id, kind, action_id, run_after)
        VALUES (gen_random_uuid(), org, 'verify', a.id, rep.reported_at);
    END IF;
  END IF;
  RETURN QUERY SELECT rep.id, rep.action_id, rep.outcome, rep.cost_state, used,
    rep.late, rep.reported_at,
    (SELECT x.execution_status FROM public.actions x WHERE x.id = a.id), false;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION offer_chat_approval(p_action uuid, p_with_buttons boolean) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  t timestamptz := clock_timestamp();
  a public.actions%ROWTYPE;
  n integer;
BEGIN
  IF p_with_buttons IS NULL THEN
    RAISE EXCEPTION 'offer_chat_approval: with or without buttons' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO a FROM public.actions x WHERE x.id = p_action AND x.org_id = o;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'offer_chat_approval: no such action in this org' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- 0093 (ADR-014 §2.5): a sandbox action is approved in the dashboard only; nobody is paged.
  IF a.sandbox OR a.authorization_status <> 'PENDING'
     OR NOT coalesce((SELECT s.chat_enabled FROM public.notification_settings s WHERE s.org_id = o), false)
     OR NOT public.chat_estimate_within_ceiling(o, a.id) THEN
    RETURN 0;
  END IF;
  WITH made AS (
    INSERT INTO public.approval_prompts
        (id, org_id, action_id, identity_id, provider, snapshot_hash, with_buttons, created_at, expires_at)
      SELECT gen_random_uuid(), o, a.id, i.id, i.provider, a.snapshot_hash, p_with_buttons, t, a.expires_at
        FROM public.chat_identities i
       WHERE i.org_id = o AND i.state = 'live'
         AND ((i.provider = 'telegram' AND i.destination ~ '^[1-9][0-9]{0,19}$')
           OR (i.provider = 'slack' AND i.destination ~ '^D[A-Z0-9]{8,20}$'))
      ON CONFLICT (action_id, identity_id) DO NOTHING
      RETURNING id, identity_id, provider
  ), sent AS (
    INSERT INTO public.chat_deliveries
        (id, org_id, kind, channel, destination, source_id, prompt_id, status, attempt,
         created_at, expires_at, next_attempt_at)
      SELECT gen_random_uuid(), o, 'approval_pending', m.provider, i.destination, m.id, m.id,
             'pending', 0, t, a.expires_at, t
        FROM made m JOIN public.chat_identities i ON i.id = m.identity_id
      RETURNING 1
  )
  SELECT count(*) INTO n FROM sent;
  RETURN n;
END
$$;
