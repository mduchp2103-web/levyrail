-- Issue #193 (found by C4 in the review of #183; pre-existing since 0015). The verification axis
-- had no execution precondition: a verify job, two passing result rows and a VERIFIED event
-- committed for an action that was never approved or executed. apply_action_event (0024,
-- transitions otherwise unchanged) now accepts a verification event only while execution is
-- SUCCEEDED. The worker already queues a verify job only after SUCCEEDED, so no legitimate path
-- changes. The search_path keeps pg_temp last (0026).
CREATE OR REPLACE FUNCTION apply_action_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a actions%ROWTYPE;
  cur text;
  ok boolean;
  auth text;
  exec text;
  ver text;
  outcome_source text;
BEGIN
  SELECT * INTO a FROM actions WHERE id = NEW.action_id FOR UPDATE;
  IF a.org_id IS DISTINCT FROM NEW.org_id THEN PERFORM reject_cross_org('action_id'); END IF;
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
      -- Only a cms_post action can be queued for dispatch. A generic action stays NOT_STARTED
      -- until the delegated transitions exist (ADR-007 §2.3, slice S4): fail closed.
      (cur = 'NOT_STARTED' AND NEW.to_status = 'QUEUED' AND a.authorization_status = 'AUTHORIZED'
          AND a.target_kind = 'cms_post')
      OR (cur = 'QUEUED' AND NEW.to_status = 'NOT_STARTED')
      OR (cur = 'QUEUED' AND NEW.to_status = 'DISPATCHING' AND a.authorization_status = 'AUTHORIZED')
      OR (cur = 'DISPATCHING' AND NEW.to_status IN ('SUCCEEDED', 'FAILED', 'UNKNOWN'))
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
          AND EXISTS (SELECT 1 FROM users u WHERE u.id = NEW.actor_id AND u.org_id = a.org_id))
    -- Verification is about an executed effect (rule 6, issue #193): an event on this axis is
    -- accepted only once execution has SUCCEEDED. Before that there is nothing to verify, and an
    -- action that never executed can never read VERIFIED, FAILED or UNKNOWN on this axis.
    ELSE NEW.to_status IN ('VERIFIED', 'FAILED', 'UNKNOWN') AND a.execution_status = 'SUCCEEDED'
  END;
  -- Fail closed: a NULL anywhere in the predicate is a refusal, not a pass.
  IF ok IS NOT TRUE THEN
    RAISE EXCEPTION 'action %: % % → % is not allowed', a.id, NEW.axis, cur, NEW.to_status
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.seq := coalesce((SELECT max(seq) FROM action_events WHERE action_id = a.id), 0) + 1;
  auth := CASE WHEN NEW.axis = 'authorization' THEN NEW.to_status ELSE a.authorization_status END;
  exec := CASE WHEN NEW.axis = 'execution' THEN NEW.to_status ELSE a.execution_status END;
  ver := CASE WHEN NEW.axis = 'verification' THEN NEW.to_status ELSE a.verification_status END;
  -- The source of the event that set the current execution status: this event, or the latest
  -- execution event already stored.
  outcome_source := CASE WHEN NEW.axis = 'execution' THEN NEW.source ELSE (
    SELECT e.source FROM action_events e
    WHERE e.action_id = a.id AND e.axis = 'execution' ORDER BY e.seq DESC LIMIT 1) END;
  PERFORM set_config('levyrail.action_apply', a.id::text, true);
  UPDATE actions SET
    authorization_status = auth,
    execution_status = exec,
    verification_status = ver,
    evidence_level = action_evidence_level(ver, exec, outcome_source),
    -- Closed once: execution concluded, or the action ended before dispatch. Never while UNKNOWN.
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
-- The same rule as a table constraint (independent review of this migration). It is checked
-- against the rows that already exist, so the migration stops, naming this constraint, on a
-- database that holds a verification status on an unexecuted action (possible until now): such a
-- row would otherwise keep reading VERIFIED and turn into evidence level `verified` once the
-- action executes later. It also holds on every future path, whatever writes the row.
ALTER TABLE "actions" ADD CONSTRAINT "actions_verification_needs_execution" CHECK ("actions"."verification_status" = 'NOT_CHECKED' OR "actions"."execution_status" = 'SUCCEEDED');
