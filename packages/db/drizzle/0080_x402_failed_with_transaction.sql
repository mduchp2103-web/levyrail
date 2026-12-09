-- Hand-written (ADR-009 §2.5 as amended on 8/12/2026, issue #845 item 2; api-spec §4.3, §4.14).
-- report_execution_result: the body of 0076 with one change, marked 0080. For `x402.payment`
-- only, a live `failed` report that names a transaction (a non-null external_action_id) moves the
-- execution DISPATCHING -> UNKNOWN with the closed reason `failed_with_transaction`, not FAILED.
-- Nothing else is written differently: the report is stored as reported, and because the
-- execution is not FAILED, wallet_settle() (0062) leaves the wallet hold HELD and the cost hold
-- follows the path of UNKNOWN. A person resolves it (api-spec §4.7): confirmed_not_written ->
-- RELEASED, confirmed_executed -> SPENT. A late report is `late_report`, as before. A `failed`
-- report with no transaction, and every other action type, is unchanged.
-- apply_action_event: the body of 0057 with the same rule in its guard of a report's event, so
-- no path can end such a payment FAILED from its report.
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
CREATE OR REPLACE FUNCTION apply_action_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a public.actions%ROWTYPE;
  cur text;
  ok boolean;
  auth text;
  exec text;
  ver text;
  outcome_source text;
BEGIN
  SELECT * INTO a FROM public.actions WHERE id = NEW.action_id FOR UPDATE;
  IF a.org_id IS DISTINCT FROM NEW.org_id THEN PERFORM public.reject_cross_org('action_id'); END IF;
  cur := CASE NEW.axis WHEN 'authorization' THEN a.authorization_status
                       WHEN 'execution' THEN a.execution_status
                       ELSE a.verification_status END;
  IF NEW.from_status IS DISTINCT FROM cur THEN
    RAISE EXCEPTION 'action %: % is %, not %', a.id, NEW.axis, cur, NEW.from_status
      USING ERRCODE = 'serialization_failure';
  END IF;
  IF a.closed_at IS NOT NULL AND NEW.axis <> 'verification' THEN
    RAISE EXCEPTION 'action %: closed; only verification events may follow', a.id
      USING ERRCODE = 'check_violation';
  END IF;
  ok := CASE NEW.axis
    WHEN 'authorization' THEN
      (cur = 'PENDING' AND NEW.to_status IN ('AUTHORIZED', 'DENIED', 'REJECTED', 'EXPIRED', 'CANCELLED'))
      OR (cur = 'AUTHORIZED' AND NEW.to_status IN ('INVALIDATED', 'CANCELLED', 'EXPIRED')
          AND a.execution_status IN ('NOT_STARTED', 'QUEUED'))
    WHEN 'execution' THEN
      -- Only a managed cms_post action can be queued for dispatch.
      (cur = 'NOT_STARTED' AND NEW.to_status = 'QUEUED' AND a.authorization_status = 'AUTHORIZED'
          AND a.target_kind = 'cms_post' AND a.execution_mode = 'managed')
      OR (cur = 'QUEUED' AND NEW.to_status = 'NOT_STARTED')
      OR (cur = 'QUEUED' AND NEW.to_status = 'DISPATCHING' AND a.authorization_status = 'AUTHORIZED')
      -- ADR-007 §2.3: a delegated execution starts with its token, in the token's transaction.
      OR (cur = 'NOT_STARTED' AND NEW.to_status = 'DISPATCHING' AND a.execution_mode = 'delegated'
          AND a.authorization_status = 'AUTHORIZED' AND NEW.source = 'token'
          AND EXISTS (SELECT 1 FROM public.execution_tokens t
                        WHERE t.action_id = a.id AND t.created_xact = pg_current_xact_id()::text))
      OR (cur = 'DISPATCHING' AND NEW.to_status IN ('SUCCEEDED', 'FAILED', 'UNKNOWN')
          AND a.execution_mode = 'managed')
      -- ADR-007 §2.4: a delegated execution leaves DISPATCHING without a report only when its
      -- token is unredeemed and has expired (database wall clock) or was revoked; the reason
      -- says which. Its SUCCEEDED and FAILED come from the result report (S7).
      OR (cur = 'DISPATCHING' AND NEW.to_status = 'UNKNOWN' AND a.execution_mode = 'delegated'
          AND NEW.source = 'token_expiry' AND NEW.actor_kind = 'system'
          AND EXISTS (SELECT 1 FROM public.execution_tokens t
                        WHERE t.action_id = a.id AND t.redeemed_at IS NULL
                          AND NEW.reason = CASE WHEN t.revoked_at IS NOT NULL THEN 'token_revoked'
                                                WHEN t.expires_at <= clock_timestamp() THEN 'token_expired' END))
      -- ADR-007 §2.5: the result report of this transaction ends a delegated execution. While
      -- the token is live the outcome is the reported one; a late report only ever says UNKNOWN.
      OR (cur = 'DISPATCHING' AND a.execution_mode = 'delegated' AND NEW.source = 'report'
          AND NEW.actor_kind = 'system'
          AND EXISTS (SELECT 1 FROM public.execution_reports er
                        WHERE er.action_id = a.id AND er.created_xact = pg_current_xact_id()::text
                          AND NEW.to_status = CASE WHEN er.late THEN 'UNKNOWN'
                                                   WHEN er.outcome = 'succeeded' THEN 'SUCCEEDED'
                                                   -- 0080 (ADR-009 §2.5 amended): a payment reported
                                                   -- failed with a transaction is never FAILED here.
                                                   WHEN er.outcome = 'failed' AND a.type = 'x402.payment'
                                                        AND er.external_action_id IS NOT NULL THEN 'UNKNOWN'
                                                   WHEN er.outcome = 'failed' THEN 'FAILED'
                                                   ELSE 'UNKNOWN' END))
      -- ADR-001c §1: UNKNOWN → SUCCEEDED only by reconciliation (a read-back proving the
      -- publish); UNKNOWN → FAILED only by a recorded operator decision of a user of this org,
      -- with reason confirmed_not_written and the decision's note and evidence in data.
      OR (cur = 'UNKNOWN' AND NEW.to_status = 'SUCCEEDED' AND NEW.source = 'reconcile'
          -- 0057 (ADR-007 §2.4 item 1): for a delegated action only with the `present`
          -- observation row of this transaction, named by the event.
          AND (a.execution_mode IS DISTINCT FROM 'delegated'
               OR (NEW.actor_kind = 'system'
                   AND EXISTS (SELECT 1 FROM public.action_observations o
                                 WHERE o.action_id = a.id AND o.org_id = a.org_id
                                   AND o.result = 'present'
                                   AND o.created_xact = pg_current_xact_id()::text
                                   AND o.id::text = NEW.data->>'observation_id'))))
      OR (cur = 'UNKNOWN' AND NEW.to_status = 'FAILED' AND NEW.source = 'operator'
          AND NEW.actor_kind = 'user' AND NEW.actor_id IS NOT NULL
          AND coalesce(NEW.reason, '') = 'confirmed_not_written'
          AND coalesce(NEW.data->>'note', '') <> ''
          AND coalesce(jsonb_typeof(NEW.data->'evidence'), 'null') IN ('object', 'array', 'string')
          AND coalesce(NEW.data->'evidence', 'null'::jsonb) NOT IN ('{}'::jsonb, '[]'::jsonb, '""'::jsonb)
          AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = NEW.actor_id AND u.org_id = a.org_id))
      -- ADR-007 §2.4 item 2: for a delegated action the operator may also record that the
      -- effect was executed, with a non-blank note. The level stays self_reported.
      OR (cur = 'UNKNOWN' AND NEW.to_status = 'SUCCEEDED' AND a.execution_mode = 'delegated'
          AND NEW.source = 'operator' AND NEW.actor_kind = 'user' AND NEW.actor_id IS NOT NULL
          AND coalesce(NEW.reason, '') = 'confirmed_executed'
          AND jsonb_typeof(NEW.data->'note') = 'string'
          AND regexp_replace(NEW.data->>'note', '[[:space:]\u00a0\u2000-\u200b\u3000]', '', 'g') <> ''
          AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = NEW.actor_id AND u.org_id = a.org_id))
    -- Verification is about an executed effect (rule 6, issue #193): an event on this axis is
    -- accepted only once execution has SUCCEEDED.
    ELSE NEW.to_status IN ('VERIFIED', 'FAILED', 'UNKNOWN') AND a.execution_status = 'SUCCEEDED'
  END;
  -- Fail closed: a NULL anywhere in the predicate is a refusal, not a pass.
  IF ok IS NOT TRUE THEN
    RAISE EXCEPTION 'action %: % % → % is not allowed', a.id, NEW.axis, cur, NEW.to_status
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.seq := coalesce((SELECT max(seq) FROM public.action_events WHERE action_id = a.id), 0) + 1;
  auth := CASE WHEN NEW.axis = 'authorization' THEN NEW.to_status ELSE a.authorization_status END;
  exec := CASE WHEN NEW.axis = 'execution' THEN NEW.to_status ELSE a.execution_status END;
  ver := CASE WHEN NEW.axis = 'verification' THEN NEW.to_status ELSE a.verification_status END;
  outcome_source := CASE WHEN NEW.axis = 'execution' THEN NEW.source ELSE (
    SELECT e.source FROM public.action_events e
    WHERE e.action_id = a.id AND e.axis = 'execution' ORDER BY e.seq DESC LIMIT 1) END;
  PERFORM set_config('levyrail.action_apply', a.id::text, true);
  UPDATE public.actions SET
    authorization_status = auth,
    execution_status = exec,
    verification_status = ver,
    evidence_level = public.action_evidence_level(ver, exec, outcome_source),
    closed_at = CASE
      WHEN a.closed_at IS NOT NULL THEN a.closed_at
      WHEN exec IN ('SUCCEEDED', 'FAILED') THEN NEW.occurred_at
      WHEN exec = 'NOT_STARTED' AND auth IN ('DENIED', 'REJECTED', 'EXPIRED', 'CANCELLED', 'INVALIDATED') THEN NEW.occurred_at
      ELSE NULL END
  WHERE id = a.id;
  PERFORM set_config('levyrail.action_apply', 'off', true);
  -- 0057: a delegated action with a plan that ends UNKNOWN gets its first observation at once
  -- (ADR-007 §2.4 item 1), whatever made it UNKNOWN: expiry, revocation or a report.
  IF NEW.axis = 'execution' AND NEW.to_status = 'UNKNOWN' AND a.execution_mode = 'delegated'
     AND cardinality(coalesce(a.planned_checks, '{}'::text[])) > 0 THEN
    INSERT INTO public.jobs (id, org_id, kind, action_id, run_after)
      VALUES (gen_random_uuid(), a.org_id, 'reconcile', a.id, clock_timestamp())
      ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END
$$;
