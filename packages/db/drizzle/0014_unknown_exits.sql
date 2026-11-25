-- LEV-003a (ADR-001c §1): exits from execution UNKNOWN.
-- 0013 let any source move UNKNOWN → SUCCEEDED | FAILED. A read of the untouched draft does not
-- prove that a timed-out write will never land, so FAILED now needs a recorded operator decision
-- (actor = a user of the action's org, source 'operator', reason 'confirmed_not_written').
-- Only the function body changes; the trigger stays.
CREATE OR REPLACE FUNCTION apply_action_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  a actions%ROWTYPE;
  cur text;
  ok boolean;
  auth text;
  exec text;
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
      (cur = 'NOT_STARTED' AND NEW.to_status = 'QUEUED' AND a.authorization_status = 'AUTHORIZED')
      OR (cur = 'QUEUED' AND NEW.to_status = 'NOT_STARTED')
      OR (cur = 'QUEUED' AND NEW.to_status = 'DISPATCHING' AND a.authorization_status = 'AUTHORIZED')
      OR (cur = 'DISPATCHING' AND NEW.to_status IN ('SUCCEEDED', 'FAILED', 'UNKNOWN'))
      -- ADR-001c §1: UNKNOWN → FAILED only by a recorded operator decision of a user of this
      -- org; never by reconciliation or dispatch. (UNKNOWN → SUCCEEDED keeps 0013's rule.)
      OR (cur = 'UNKNOWN' AND NEW.to_status = 'SUCCEEDED')
      OR (cur = 'UNKNOWN' AND NEW.to_status = 'FAILED' AND NEW.source = 'operator'
          AND NEW.actor_kind = 'user' AND NEW.reason = 'confirmed_not_written'
          AND EXISTS (SELECT 1 FROM users u WHERE u.id = NEW.actor_id AND u.org_id = a.org_id))
    ELSE NEW.to_status IN ('VERIFIED', 'FAILED', 'UNKNOWN')
  END;
  IF NOT ok THEN
    RAISE EXCEPTION 'action %: % % → % is not allowed', a.id, NEW.axis, cur, NEW.to_status
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.seq := coalesce((SELECT max(seq) FROM action_events WHERE action_id = a.id), 0) + 1;
  auth := CASE WHEN NEW.axis = 'authorization' THEN NEW.to_status ELSE a.authorization_status END;
  exec := CASE WHEN NEW.axis = 'execution' THEN NEW.to_status ELSE a.execution_status END;
  PERFORM set_config('levyrail.action_apply', 'on', true);
  UPDATE actions SET
    authorization_status = auth,
    execution_status = exec,
    verification_status = CASE WHEN NEW.axis = 'verification' THEN NEW.to_status ELSE a.verification_status END,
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
