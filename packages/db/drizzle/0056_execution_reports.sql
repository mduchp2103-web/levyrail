CREATE TABLE "execution_reports" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"token_id" uuid NOT NULL,
	"api_key_id" uuid NOT NULL,
	"outcome" text NOT NULL,
	"external_action_id" text,
	"cost_state" text NOT NULL,
	"usage_result" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"late" boolean NOT NULL,
	"idempotency_key" text NOT NULL,
	"fingerprint" text NOT NULL,
	"reported_at" timestamp with time zone NOT NULL,
	"created_xact" text DEFAULT (pg_current_xact_id())::text NOT NULL,
	CONSTRAINT "execution_reports_action_id_unique" UNIQUE("action_id"),
	CONSTRAINT "execution_reports_outcome_known" CHECK ("execution_reports"."outcome" IN ('succeeded', 'failed', 'unknown')),
	CONSTRAINT "execution_reports_cost_state_known" CHECK ("execution_reports"."cost_state" IN ('reported', 'unknown')),
	CONSTRAINT "execution_reports_fingerprint_hex" CHECK ("execution_reports"."fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "execution_reports_texts" CHECK (btrim("execution_reports"."idempotency_key") <> '' AND length("execution_reports"."idempotency_key") <= 255 AND ("execution_reports"."external_action_id" IS NULL OR (btrim("execution_reports"."external_action_id") <> '' AND length("execution_reports"."external_action_id") <= 255)))
);
--> statement-breakpoint
ALTER TABLE "cost_alerts" DROP CONSTRAINT "cost_alerts_kind_known";--> statement-breakpoint
ALTER TABLE "execution_reports" ADD CONSTRAINT "execution_reports_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_reports" ADD CONSTRAINT "execution_reports_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_reports" ADD CONSTRAINT "execution_reports_token_id_execution_tokens_id_fk" FOREIGN KEY ("token_id") REFERENCES "public"."execution_tokens"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "execution_reports" ADD CONSTRAINT "execution_reports_api_key_id_api_keys_id_fk" FOREIGN KEY ("api_key_id") REFERENCES "public"."api_keys"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "execution_reports_org_idx" ON "execution_reports" USING btree ("org_id","reported_at");--> statement-breakpoint
ALTER TABLE "cost_alerts" ADD CONSTRAINT "cost_alerts_kind_known" CHECK ("cost_alerts"."kind" IN ('usage_mismatch', 'unsettled_report'));
--> statement-breakpoint
-- LEV-012 S7 (docs/lev-012/spec.md §9.1; ADR-007 §2.5, §2.6, §2.8). The result report of a
-- delegated action: what the customer's executor says happened and what it cost. One row per
-- action, written only by report_execution_result, in one transaction with the redemption of
-- the token, the execution event and the cost settlement. Never closed by a kill switch.
GRANT SELECT ON execution_reports TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "execution_reports" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY execution_reports_tenant ON "execution_reports" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER execution_reports_same_org BEFORE INSERT ON "execution_reports"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('action_id:actions',
    'token_id:execution_tokens', 'api_key_id:api_keys');
--> statement-breakpoint
-- A new row, whoever inserts it: stamped by the database, for the action's own token, and
-- `late` is what the database clock says about that token (never the caller's word).
-- Triggers fire in name order: *_same_org runs first.
CREATE FUNCTION check_execution_report_start() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  tok public.execution_tokens%ROWTYPE;
BEGIN
  NEW.reported_at := clock_timestamp();
  NEW.created_xact := pg_current_xact_id()::text;
  SELECT * INTO tok FROM public.execution_tokens t WHERE t.id = NEW.token_id;
  IF tok.action_id IS DISTINCT FROM NEW.action_id THEN
    RAISE EXCEPTION 'execution_reports: the token is not this action''s'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.late := tok.revoked_at IS NOT NULL OR tok.expires_at <= NEW.reported_at;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER execution_reports_start BEFORE INSERT ON "execution_reports"
  FOR EACH ROW EXECUTE FUNCTION check_execution_report_start();
--> statement-breakpoint
CREATE TRIGGER execution_reports_append_only BEFORE UPDATE OR DELETE ON "execution_reports"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER execution_reports_no_truncate BEFORE TRUNCATE ON "execution_reports"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- ADR-007 §2.8: a report is evidence of what the customer says. When it arrives after the
-- execution already ended UNKNOWN (its token expired), no execution event follows, and the
-- level rises from none to self_reported here — never above it, and the axis does not move.
-- The update passes guard_actions the way apply_action_event's does (one trigger level below).
CREATE FUNCTION note_execution_report() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM set_config('levyrail.action_apply', NEW.action_id::text, true);
  UPDATE public.actions SET evidence_level = 'self_reported'
    WHERE id = NEW.action_id AND execution_status = 'UNKNOWN' AND evidence_level IS NULL;
  PERFORM set_config('levyrail.action_apply', 'off', true);
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER execution_reports_note AFTER INSERT ON "execution_reports"
  FOR EACH ROW EXECUTE FUNCTION note_execution_report();
--> statement-breakpoint
-- The execution axis (amends 0053). For a delegated action, DISPATCHING → SUCCEEDED | FAILED |
-- UNKNOWN is now also accepted with source 'report', for the report row of this transaction.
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
                                                   WHEN er.outcome = 'failed' THEN 'FAILED'
                                                   ELSE 'UNKNOWN' END))
      -- ADR-001c §1: UNKNOWN → SUCCEEDED only by reconciliation (a read-back proving the
      -- publish); UNKNOWN → FAILED only by a recorded operator decision of a user of this org,
      -- with reason confirmed_not_written and the decision's note and evidence in data.
      OR (cur = 'UNKNOWN' AND NEW.to_status = 'SUCCEEDED' AND NEW.source = 'reconcile')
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
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- operator_settle_unknown (amends 0055; C4 review of #757): an `action` operation is not
-- settled by hand while its execution is still DISPATCHING. Otherwise a hold released by an
-- operator would meet the report with nothing to meter against (rule 7).
CREATE OR REPLACE FUNCTION operator_settle_unknown(p_operation uuid, p_user uuid, p_decision text, p_note text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org uuid := public.app_current_org_id();
  o public.model_operations%ROWTYPE;
  r public.cost_reservations%ROWTYPE;
  ev uuid := gen_random_uuid();
  t timestamptz;
  cur text;
BEGIN
  IF org IS NULL THEN
    RAISE EXCEPTION 'operation_not_found: no org in the session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_decision IS NULL OR p_decision NOT IN ('not_charged', 'charged_at_cap')
     OR regexp_replace(coalesce(p_note, ''), '[[:space:]  -​　]', '', 'g') = '' THEN
    RAISE EXCEPTION 'settle_invalid: a decision (not_charged or charged_at_cap) and a note are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- The action's own row first (the lock order of the result report: action, budget,
  -- reservation). While its execution is DISPATCHING the outcome is not unknown yet: the token
  -- is live or about to end, and a report may still bring the real cost.
  PERFORM 1 FROM public.actions a
    WHERE a.id = (SELECT x.action_id FROM public.model_operations x
                    WHERE x.id = p_operation AND x.org_id = org)
    FOR UPDATE;
  PERFORM 1 FROM public.budgets bu
    JOIN public.cost_reservations cr ON cr.budget_id = bu.id
    WHERE cr.operation_id = p_operation AND cr.org_id = org FOR UPDATE OF bu;
  SELECT * INTO r FROM public.cost_reservations cr
    WHERE cr.operation_id = p_operation AND cr.org_id = org FOR UPDATE;
  IF FOUND THEN
    SELECT * INTO o FROM public.model_operations x WHERE x.id = p_operation AND x.org_id = org;
  END IF;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_user AND u.org_id = org) THEN
    RAISE EXCEPTION 'operation_not_found: no such operation' USING ERRCODE = 'check_violation';
  END IF;
  IF o.kind = 'action' AND (SELECT a.execution_status FROM public.actions a WHERE a.id = o.action_id)
       = 'DISPATCHING' THEN
    RAISE EXCEPTION 'outcome_not_unknown: the execution is still open; its report or its token''s expiry comes first'
      USING ERRCODE = 'check_violation';
  END IF;
  IF r.status <> 'PENDING' THEN
    RAISE EXCEPTION 'hold_not_pending: the hold is %', r.status USING ERRCODE = 'check_violation';
  END IF;
  t := clock_timestamp();
  IF p_decision = 'charged_at_cap' THEN
    cur := CASE o.kind WHEN 'action' THEN o.currency
      ELSE (SELECT pv.currency FROM public.price_versions pv WHERE pv.id = o.price_version_id) END;
    INSERT INTO public.cost_entries (id, org_id, operation_id, kind, amount_num, amount_den, currency,
        source_ref, occurred_at)
      VALUES (gen_random_uuid(), org, o.id, 'metered', r.amount_micros, 1, cur, 'operator:' || ev::text, t);
  END IF;
  INSERT INTO public.cost_events (id, org_id, operation_id, from_status, to_status, reason, data,
      occurred_at, actor_kind, actor_user_id)
    VALUES (ev, org, o.id, 'PENDING',
      CASE p_decision WHEN 'charged_at_cap' THEN 'METERED' ELSE 'RELEASED' END,
      CASE p_decision WHEN 'charged_at_cap' THEN 'operator_charged_at_cap' ELSE 'operator_not_charged' END,
      jsonb_build_object('note', p_note), t, 'user', p_user);
END
$$;
--> statement-breakpoint
-- report_execution_result (ADR-007 §2.5). The org comes from app.org_id. Lock order: the
-- action's own row, then budget and reservation (record_reported_usage). No kill switch lock:
-- a report is always taken. Order of checks:
--   1. action_not_found  — unknown action, another tenant's, a key that is not a live agent key
--      of the action's own agent, or a token (id and hash) that is not this action's: one
--      answer for all, nothing written (no org in the session: insufficient_privilege);
--   2. a report exists: the same idempotency key and fingerprint → the stored row, replayed;
--      the same key, another fingerprint → idempotency_key_mismatch; another key →
--      result_already_reported;
--   3. report_invalid (invalid_parameter_value) — outcome, cost, key or fingerprint malformed;
--      usage_invalid from record_reported_usage;
--   4. the report row (late by the database clock), the token redeemed, and
--      - execution DISPATCHING: one event, source 'report' — the reported outcome while the
--        token is live, UNKNOWN when the report is late;
--      - execution already ended (UNKNOWN by expiry, or decided by an operator): no event;
--      - cost 'reported': record_reported_usage on the action's hold while it is PENDING; when
--        an operator has already settled it, nothing is metered: every item is 'unsettled'
--        and an unsettled_report alert keeps what was reported for a person to look at;
--      - cost 'unknown': nothing; the hold stays PENDING and counted;
--      - p_verify (the caller says the adapter has a check plan): a verify job, only when
--        the execution has just become SUCCEEDED.
CREATE FUNCTION report_execution_result(p_action uuid, p_token_id uuid, p_token_hash text,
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
           AND k.user_id IS NULL AND k.revoked_at IS NULL) THEN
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
    to_status := CASE WHEN rep.late THEN 'UNKNOWN'
                      WHEN p_outcome = 'succeeded' THEN 'SUCCEEDED'
                      WHEN p_outcome = 'failed' THEN 'FAILED' ELSE 'UNKNOWN' END;
    INSERT INTO public.action_events (id, org_id, action_id, axis, from_status, to_status,
        actor_kind, source, reason, data, occurred_at)
      VALUES (gen_random_uuid(), org, a.id, 'execution', 'DISPATCHING', to_status, 'system', 'report',
        CASE WHEN rep.late THEN 'late_report' END,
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
REVOKE ALL ON FUNCTION report_execution_result(uuid, uuid, text, uuid, text, text, jsonb, text, text, boolean)
  FROM PUBLIC, levyrail_auth;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION report_execution_result(uuid, uuid, text, uuid, text, text, jsonb, text, text, boolean)
  TO levyrail_app;
