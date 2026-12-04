-- LEV-012 S5b (docs/lev-012/spec.md §7.1; ADR-007 §2.4). How a delegated execution ends without
-- a report, how an unexecuted action expires, and the operator's second exit from UNKNOWN.
-- No table changes.

-- The execution axis (amends 0052). For a delegated action:
--   DISPATCHING → UNKNOWN      only with source 'token_expiry', for an unredeemed token that has
--                              expired or was revoked;
--   DISPATCHING → SUCCEEDED | FAILED   not yet (the result report of S7);
--   UNKNOWN → SUCCEEDED        also by the operator decision 'confirmed_executed'.
-- For a managed action nothing changes.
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
-- expire_execution_token: the work of a token_expiry job (the worker calls it under its claim
-- and closes the job in the same transaction). No network. The org comes from app.org_id.
-- Lock: the action's own row only. The hold is not touched: it stays PENDING and counted until
-- a report or an operator settles it (ADR-007 §2.6). Returns:
--   'expired' | 'revoked'  one event DISPATCHING → UNKNOWN (reason token_expired | token_revoked);
--   'not_due'              the token is live on the database clock: nothing written, and the
--                          caller keeps the job open;
--   'noop'                 the execution is no longer DISPATCHING (a report or an earlier run
--                          ended it), or the token was redeemed: nothing written.
-- Unknown action, another tenant's, a managed one or one without a token: action_not_found.
CREATE FUNCTION expire_execution_token(p_action uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org uuid := public.app_current_org_id();
  a public.actions%ROWTYPE;
  tok public.execution_tokens%ROWTYPE;
  t timestamptz;
  why text;
BEGIN
  IF org IS NULL THEN
    RAISE EXCEPTION 'action_not_found: no org in the session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO a FROM public.actions x WHERE x.id = p_action AND x.org_id = org FOR UPDATE;
  IF FOUND THEN
    SELECT * INTO tok FROM public.execution_tokens x WHERE x.action_id = a.id;
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'action_not_found: no such action with a token' USING ERRCODE = 'check_violation';
  END IF;
  IF a.execution_status <> 'DISPATCHING' OR tok.redeemed_at IS NOT NULL THEN
    RETURN 'noop';
  END IF;
  t := clock_timestamp();
  why := CASE WHEN tok.revoked_at IS NOT NULL THEN 'token_revoked'
              WHEN tok.expires_at <= t THEN 'token_expired' END;
  IF why IS NULL THEN
    RETURN 'not_due';
  END IF;
  INSERT INTO public.action_events (id, org_id, action_id, axis, from_status, to_status,
      actor_kind, source, reason, occurred_at)
    VALUES (gen_random_uuid(), org, a.id, 'execution', 'DISPATCHING', 'UNKNOWN',
      'system', 'token_expiry', why, t);
  RETURN CASE why WHEN 'token_revoked' THEN 'revoked' ELSE 'expired' END;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION expire_execution_token(uuid) FROM PUBLIC, levyrail_auth;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION expire_execution_token(uuid) TO levyrail_app;
--> statement-breakpoint
-- expire_action: the work of an `expire` job (queued at propose with run_after = expires_at).
-- An action that nobody executed in time ends EXPIRED and gives its hold back, in one
-- transaction. Lock order: the action's own row, then the budget and the reservation
-- (release_hold). Returns:
--   'expired'  authorization PENDING | AUTHORIZED → EXPIRED (source 'expire'), the hold released
--              when the action has one that is still RESERVED;
--   'not_due'  expires_at is still ahead on the database clock: nothing written;
--   'noop'     the action is decided otherwise, or its execution has started (a token was
--              issued: the token's own expiry ends it), or it is queued for a managed dispatch
--              (the dispatch path of LEV-002 expires it): nothing written.
-- Unknown action or another tenant's: action_not_found.
CREATE FUNCTION expire_action(p_action uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org uuid := public.app_current_org_id();
  a public.actions%ROWTYPE;
  op uuid;
  t timestamptz;
BEGIN
  IF org IS NULL THEN
    RAISE EXCEPTION 'action_not_found: no org in the session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO a FROM public.actions x WHERE x.id = p_action AND x.org_id = org FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'action_not_found: no such action' USING ERRCODE = 'check_violation';
  END IF;
  IF a.authorization_status NOT IN ('PENDING', 'AUTHORIZED') OR a.execution_status <> 'NOT_STARTED'
     OR EXISTS (SELECT 1 FROM public.execution_tokens x WHERE x.action_id = a.id) THEN
    RETURN 'noop';
  END IF;
  t := clock_timestamp();
  IF (a.expires_at <= t) IS NOT TRUE THEN
    RETURN 'not_due';
  END IF;
  INSERT INTO public.action_events (id, org_id, action_id, axis, from_status, to_status,
      actor_kind, source, reason, occurred_at)
    VALUES (gen_random_uuid(), org, a.id, 'authorization', a.authorization_status, 'EXPIRED',
      'system', 'expire', 'action_expired', t);
  SELECT o.id INTO op FROM public.model_operations o WHERE o.action_id = a.id AND o.kind = 'action';
  IF FOUND THEN
    PERFORM public.release_hold(op, 'action_expired');
  END IF;
  RETURN 'expired';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION expire_action(uuid) FROM PUBLIC, levyrail_auth;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION expire_action(uuid) TO levyrail_app;
