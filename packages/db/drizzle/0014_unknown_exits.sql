-- LEV-003a (ADR-001c §1): exits from execution UNKNOWN.
-- 0013 let any source move UNKNOWN → SUCCEEDED | FAILED. A read of the untouched draft does not
-- prove that a timed-out write will never land, so FAILED now needs a recorded operator decision
-- (actor = a user of the action's org, source 'operator', reason 'confirmed_not_written', note and
-- evidence in data), SUCCEEDED needs source 'reconcile', and a NULL predicate now refuses.
-- claim_jobs gains a kinds filter, so a worker claims only the job kinds it can run.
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
    ELSE NEW.to_status IN ('VERIFIED', 'FAILED', 'UNKNOWN')
  END;
  -- Fail closed: a NULL anywhere in the predicate is a refusal, not a pass.
  IF ok IS NOT TRUE THEN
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
--> statement-breakpoint
-- Claims due jobs of the given kinds only (Codex, #92: a worker without a verifier must not
-- lease verify jobs). Same rules as 0013's claim_jobs otherwise.
CREATE OR REPLACE FUNCTION claim_jobs(p_limit integer, p_now timestamptz, p_lease_seconds integer, p_kinds text[])
RETURNS TABLE (job_id uuid, org_id uuid, kind text, action_id uuid, claims integer, claim_token uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  j jobs%ROWTYPE;
  lease timestamptz := p_now + make_interval(secs => p_lease_seconds);
  token uuid;
  new_id uuid;
  exec text;
BEGIN
  PERFORM set_config('levyrail.job_change', 'on', true);
  FOR j IN
    SELECT * FROM jobs x
    WHERE x.kind = ANY(p_kinds)
      AND ((x.status = 'queued' AND x.run_after <= p_now)
        OR (x.status = 'claimed' AND x.lease_until <= p_now))
    ORDER BY x.run_after, x.id
    LIMIT p_limit
    FOR UPDATE OF x SKIP LOCKED
  LOOP
    token := gen_random_uuid();
    IF j.status = 'claimed' AND j.kind = 'dispatch'
       AND EXISTS (SELECT 1 FROM publish_attempts a WHERE a.action_id = j.action_id) THEN
      UPDATE jobs SET status = 'cancelled', lease_until = NULL, claim_token = NULL WHERE id = j.id;
      SELECT a.execution_status INTO exec FROM actions a WHERE a.id = j.action_id;
      IF exec = 'DISPATCHING' THEN
        INSERT INTO action_events (id, org_id, action_id, axis, from_status, to_status, actor_kind, actor_id, source, reason, occurred_at)
          VALUES (gen_random_uuid(), j.org_id, j.action_id, 'execution', 'DISPATCHING', 'UNKNOWN', 'system', NULL,
                  'claim_jobs', 'lease_expired', p_now);
      END IF;
      new_id := gen_random_uuid();
      INSERT INTO jobs (id, org_id, kind, action_id, status, run_after, lease_until, claim_token, claims)
        VALUES (new_id, j.org_id, 'reconcile', j.action_id, 'queued', p_now, NULL, NULL, 0);
      -- The reconcile job is handed out only to a worker that runs reconciles; otherwise it
      -- stays queued for one that does.
      IF NOT ('reconcile' = ANY(p_kinds)) THEN
        CONTINUE;
      END IF;
      UPDATE jobs SET status = 'claimed', lease_until = lease, claim_token = token, claims = 1 WHERE id = new_id;
      job_id := new_id; org_id := j.org_id; kind := 'reconcile'; action_id := j.action_id;
      claims := 1; claim_token := token;
    ELSE
      UPDATE jobs SET status = 'claimed', lease_until = lease, claim_token = token, claims = j.claims + 1 WHERE id = j.id;
      job_id := j.id; org_id := j.org_id; kind := j.kind; action_id := j.action_id;
      claims := j.claims + 1; claim_token := token;
    END IF;
    RETURN NEXT;
  END LOOP;
  PERFORM set_config('levyrail.job_change', 'off', true);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION claim_jobs(integer, timestamptz, integer, text[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_jobs(integer, timestamptz, integer, text[]) TO levyrail_app;
--> statement-breakpoint
-- The 0013 signature claims every kind, as before.
CREATE OR REPLACE FUNCTION claim_jobs(p_limit integer, p_now timestamptz, p_lease_seconds integer)
RETURNS TABLE (job_id uuid, org_id uuid, kind text, action_id uuid, claims integer, claim_token uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT * FROM claim_jobs(p_limit, p_now, p_lease_seconds, ARRAY['dispatch', 'reconcile', 'verify']);
$$;
