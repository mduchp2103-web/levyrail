-- LEV-012 slice S3b (ADR-008 §2.5 as amended 30/11 and 1/12; docs/lev-012/spec.md §5.1 "Locks"
-- and "Managed dispatch"): a kill switch that is on stops managed dispatch.
-- * Two lock rows per scope: the hold row of 0037 (kill_switch_locks) and a gate row in the new
--   table kill_switch_gates (founder decision on issue #278, 30/11 23:40, option b). PostgreSQL grants a new FOR SHARE on a row while a FOR UPDATE is waiting,
--   so with one row "switch on" could be starved by overlapping inserts. Exclusive requests on
--   one row do queue: a guarded insert takes the gate FOR UPDATE inside a subtransaction that is
--   rolled back at once (the lock is released; it only queued behind a setter that holds or
--   waits for the gate), then keeps the hold row FOR SHARE. A setter keeps the gate to commit,
--   then takes the hold row FOR UPDATE: it waits only for the inserts already under way.
-- * check_publish_attempt (the insert of an attempt row) passes 'global', then its org, reads
--   the switches on a fresh snapshot and raises kill_switch_active (SQLSTATE LRW01) when one
--   covers the action: no attempt row, so no CMS write (the attempt is committed first, ADR-001 §6).
-- * claim_jobs does not hand out a dispatch job of a covered action. An expired dispatch lease
--   whose attempt exists still goes to reconciliation (hard rule 5 is not suspended).
-- * A setter's wait is bounded by its caller's lock_timeout; when it gives up nothing was
--   written and the gate is released (the switch is still off).
CREATE TABLE "kill_switch_gates" (
	"scope_key" text PRIMARY KEY NOT NULL,
	CONSTRAINT "kill_switch_gates_scope_key_format" CHECK ("kill_switch_gates"."scope_key" = 'global' OR "kill_switch_gates"."scope_key" ~ '^org:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$')
);
--> statement-breakpoint
-- A gate for every hold row there is: 'global', and the orgs that set a switch under 0037.
INSERT INTO "kill_switch_gates" ("scope_key") SELECT l.scope_key FROM "kill_switch_locks" l;
--> statement-breakpoint
REVOKE ALL ON "kill_switch_gates" FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "kill_switch_gates" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TRIGGER kill_switch_gates_append_only BEFORE UPDATE OR DELETE ON "kill_switch_gates"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER kill_switch_gates_no_truncate BEFORE TRUNCATE ON "kill_switch_gates"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- The setters: as in 0037, with the gate taken before the hold row.
CREATE OR REPLACE FUNCTION apply_kill_switch(p_scope text, p_org uuid, p_api_key uuid, p_state text,
  p_actor_kind text, p_actor_user uuid, p_actor_label text, p_reason text)
RETURNS public.kill_switches
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  lock_key text := CASE WHEN p_scope = 'global' THEN 'global' ELSE 'org:' || p_org::text END;
  cur public.kill_switches%ROWTYPE;
BEGIN
  IF p_state IS NULL OR p_state NOT IN ('on', 'off') THEN
    RAISE EXCEPTION 'kill switch: state is on or off' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT public.kill_switch_note_ok(p_reason, 500) THEN
    RAISE EXCEPTION 'kill switch: a reason is required: 1 to 500 characters, not blank, no API key or long token'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_actor_kind = 'operator' AND NOT public.kill_switch_note_ok(p_actor_label, 200) THEN
    RAISE EXCEPTION 'kill switch: an operator label is required: 1 to 200 characters, not blank, no API key or long token'
      USING ERRCODE = 'check_violation';
  END IF;
  IF public.kill_switch_passed() THEN
    -- Its hold row against a setter's gate is the cycle the single pass avoids (review of #496, F2).
    RAISE EXCEPTION 'kill switch: a switch is not set in a transaction that made a guarded insert'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'kill switch: a switch is set under READ COMMITTED only'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO public.kill_switch_locks (scope_key) VALUES (lock_key) ON CONFLICT DO NOTHING;
  INSERT INTO public.kill_switch_gates (scope_key) VALUES (lock_key) ON CONFLICT DO NOTHING;
  -- The gate first, kept to commit: from here on no new guarded insert of this scope gets
  -- through. Then the hold row: waits only for the inserts that already hold it shared.
  PERFORM 1 FROM public.kill_switch_gates g WHERE g.scope_key = lock_key FOR UPDATE;
  PERFORM 1 FROM public.kill_switch_locks l WHERE l.scope_key = lock_key FOR UPDATE;
  -- One branch per scope, with plain equalities: each reads the end of one index range
  -- (IS NOT DISTINCT FROM would scan every org's history while the lock is held).
  IF p_scope = 'global' THEN
    SELECT s.* INTO cur FROM public.kill_switches s WHERE s.scope = 'global'
      ORDER BY s.seq DESC LIMIT 1;
  ELSIF p_scope = 'org' THEN
    SELECT s.* INTO cur FROM public.kill_switches s WHERE s.scope = 'org' AND s.org_id = p_org
      ORDER BY s.seq DESC LIMIT 1;
  ELSE
    SELECT s.* INTO cur FROM public.kill_switches s
      WHERE s.scope = 'api_key' AND s.org_id = p_org AND s.api_key_id = p_api_key
      ORDER BY s.seq DESC LIMIT 1;
  END IF;
  IF coalesce(cur.state, 'off') = p_state THEN
    RETURN cur;
  END IF;
  INSERT INTO public.kill_switches
      (id, scope, org_id, api_key_id, state, actor_kind, actor_user_id, actor_label, reason)
    VALUES (gen_random_uuid(), p_scope, p_org, p_api_key, p_state, p_actor_kind, p_actor_user,
            p_actor_label, p_reason)
    RETURNING * INTO cur;
  RETURN cur;
END
$$;
--> statement-breakpoint
-- Internal: a guarded insert passes one scope. The gate FOR UPDATE inside a block whose
-- subtransaction is rolled back on purpose (that releases the row lock): the insert has waited
-- behind any setter that holds or waits for the gate, and holds nothing of it afterwards. Then
-- the hold row FOR SHARE, kept to commit.
CREATE FUNCTION kill_switch_pass_scope(p_key text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  BEGIN
    PERFORM 1 FROM public.kill_switch_gates g WHERE g.scope_key = p_key FOR UPDATE;
    IF NOT FOUND THEN
      -- Without its gate an insert would not queue behind a waiting setter: never pass silently.
      RAISE EXCEPTION 'kill switch: the gate row of % is missing', p_key
        USING ERRCODE = 'internal_error';
    END IF;
    RAISE EXCEPTION 'release the gate' USING ERRCODE = 'LRW00';
  EXCEPTION WHEN SQLSTATE 'LRW00' THEN
    NULL;
  END;
  PERFORM 1 FROM public.kill_switch_locks l WHERE l.scope_key = p_key FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'kill switch: the hold row of % is missing', p_key USING ERRCODE = 'internal_error';
  END IF;
END
$$;
--> statement-breakpoint
-- Internal: the pass of a guarded insert for one org: 'global', then the org (its two rows are
-- created on first use), always in this order. READ COMMITTED only: the switches are read
-- after the pass, and an older snapshot would not show a switch committed meanwhile.
-- One pass per transaction (spec §5.1): a transaction that holds a hold row and came to a gate
-- again could wait there for a setter that waits for it — PostgreSQL would break the cycle by
-- aborting one of the two, possibly the setter. A second pass is refused instead. The mark is a
-- shared advisory lock of the transaction, keyed by the transaction's own id: a session cannot
-- release it (a transaction-level advisory lock goes with the transaction, or with the savepoint
-- that took it), cannot reset it as it could a setting (review of #496, F2), and cannot block
-- another session's pass (a shared lock, never waited for; another transaction's key is not
-- known to it). A session that takes this lock itself only has its own passes refused.
CREATE FUNCTION kill_switch_passed() RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM pg_catalog.pg_locks l
    WHERE l.locktype = 'advisory' AND l.pid = pg_catalog.pg_backend_pid() AND l.granted
      AND l.objsubid = 2 AND l.classid::bigint = 1279347760
      AND l.objid::bigint = (pg_catalog.hashtext(pg_catalog.pg_current_xact_id()::text)::bigint & 4294967295));
$$;
--> statement-breakpoint
CREATE FUNCTION kill_switch_pass(p_org uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org_key text := 'org:' || p_org::text;
BEGIN
  IF p_org IS NULL THEN
    RAISE EXCEPTION 'kill switch: a guarded insert names its organization' USING ERRCODE = 'check_violation';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'kill switch: a guarded insert runs under READ COMMITTED only'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF public.kill_switch_passed() THEN
    RAISE EXCEPTION 'kill switch: one guarded insert per transaction'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  PERFORM public.kill_switch_pass_scope('global');
  INSERT INTO public.kill_switch_locks (scope_key) VALUES (org_key) ON CONFLICT DO NOTHING;
  INSERT INTO public.kill_switch_gates (scope_key) VALUES (org_key) ON CONFLICT DO NOTHING;
  PERFORM public.kill_switch_pass_scope(org_key);
  -- The mark. The result is not read: if the key is held exclusively by another session (it
  -- cannot know this transaction's id), the pass still stands, only a later one goes unmarked.
  PERFORM pg_catalog.pg_try_advisory_xact_lock_shared(1279347760,
    pg_catalog.hashtext(pg_catalog.pg_current_xact_id()::text));
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION kill_switch_pass_scope(text), kill_switch_pass(uuid), kill_switch_passed() FROM PUBLIC;
--> statement-breakpoint
-- The insert of an attempt row (0013, 0024), now a guarded insert. Lock order (spec §5.1): the
-- action's own row first — the dispatch code already holds the action's lock and has just
-- updated this row — then the kill switch pass; no other row lock before it, and one pass
-- per transaction. Table names
-- carry their schema and pg_temp is last (0026).
CREATE OR REPLACE FUNCTION check_publish_attempt() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a public.actions%ROWTYPE;
  dispatches integer;
  attempts integer;
  covering text;
BEGIN
  SELECT * INTO a FROM public.actions WHERE id = NEW.action_id FOR UPDATE;
  IF a.org_id IS DISTINCT FROM NEW.org_id THEN PERFORM public.reject_cross_org('action_id'); END IF;
  IF (a.target_kind = 'cms_post' AND a.execution_mode = 'managed') IS NOT TRUE THEN
    RAISE EXCEPTION 'publish attempt: only a managed cms_post action has attempts (action %)', a.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF (a.execution_status = 'DISPATCHING') IS NOT TRUE THEN
    RAISE EXCEPTION 'publish attempt: action % is %, not DISPATCHING', a.id, a.execution_status
      USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.site_id = a.site_id AND NEW.post_id = a.post_id AND NEW.snapshot_hash = a.snapshot_hash) IS NOT TRUE THEN
    RAISE EXCEPTION 'publish attempt: target or snapshot differs from action %', a.id
      USING ERRCODE = 'check_violation';
  END IF;
  -- An insert that is invalid anyway was refused above with its own error; "paused" is said
  -- only of an attempt that would otherwise be made.
  PERFORM public.kill_switch_pass(a.org_id);
  covering := public.kill_switch_covering(a.org_id, a.api_key_id);
  IF covering IS NOT NULL THEN
    RAISE EXCEPTION 'kill_switch_active: a % kill switch covers action %', covering, a.id
      USING ERRCODE = 'LRW01';
  END IF;
  SELECT count(*) INTO dispatches FROM public.action_events
    WHERE action_id = a.id AND axis = 'execution' AND to_status = 'DISPATCHING';
  SELECT count(*) INTO attempts FROM public.publish_attempts WHERE action_id = a.id;
  IF attempts >= dispatches THEN
    RAISE EXCEPTION 'publish attempt: action % already has an attempt for this dispatch', a.id
      USING ERRCODE = 'unique_violation';
  END IF;
  IF (NEW.attempt_no = attempts + 1) IS NOT TRUE THEN
    RAISE EXCEPTION 'publish attempt: number must be %', attempts + 1 USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- claim_jobs (0014) with one more condition: a dispatch job of an action a switch covers is
-- not handed out — except a claimed one whose lease expired and whose attempt exists, which
-- goes to reconciliation exactly as before. No lock here: the attempt insert is what decides
-- under the locks; this only keeps a worker from picking up work it would have to drop, and a
-- paused job (claimed, no attempt, lease expired) from being handed out again while covered.
-- The condition is part of the selection, so covered jobs do not use up the batch limit.
-- A paused job of a covered action is put back to 'queued' first (not handed out): a claimed
-- job can be cancelled only with its token, and nobody holds the token of a lapsed claim, so
-- without this a paused action could be neither cancelled nor expired while the switch is on
-- (ADR-008 §2.5: cancel is still accepted under a switch).
CREATE OR REPLACE FUNCTION claim_jobs(p_limit integer, p_now timestamptz, p_lease_seconds integer, p_kinds text[])
RETURNS TABLE (job_id uuid, org_id uuid, kind text, action_id uuid, claims integer, claim_token uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.jobs%ROWTYPE;
  lease timestamptz := p_now + make_interval(secs => p_lease_seconds);
  token uuid;
  new_id uuid;
  exec text;
BEGIN
  PERFORM set_config('levyrail.job_change', 'on', true);
  IF 'dispatch' = ANY(p_kinds) THEN
    -- SKIP LOCKED: a job row another transaction holds (a worker inside its attempt) is left for
    -- the next call; claim_jobs never waits for a row lock (review of #496, F1).
    UPDATE public.jobs x SET status = 'queued', lease_until = NULL, claim_token = NULL
      WHERE x.id IN (
        SELECT y.id FROM public.jobs y
        WHERE y.kind = 'dispatch' AND y.status = 'claimed' AND y.lease_until <= p_now
          AND NOT EXISTS (SELECT 1 FROM public.publish_attempts pa WHERE pa.action_id = y.action_id)
          AND public.kill_switch_covering(y.org_id,
                (SELECT act.api_key_id FROM public.actions act WHERE act.id = y.action_id)) IS NOT NULL
        FOR UPDATE OF y SKIP LOCKED);
  END IF;
  FOR j IN
    SELECT * FROM public.jobs x
    WHERE x.kind = ANY(p_kinds)
      AND ((x.status = 'queued' AND x.run_after <= p_now)
        OR (x.status = 'claimed' AND x.lease_until <= p_now))
      AND NOT (x.kind = 'dispatch'
        AND NOT (x.status = 'claimed'
          AND EXISTS (SELECT 1 FROM public.publish_attempts pa WHERE pa.action_id = x.action_id))
        AND public.kill_switch_covering(x.org_id,
              (SELECT act.api_key_id FROM public.actions act WHERE act.id = x.action_id)) IS NOT NULL)
    ORDER BY x.run_after, x.id
    LIMIT p_limit
    FOR UPDATE OF x SKIP LOCKED
  LOOP
    token := gen_random_uuid();
    IF j.status = 'claimed' AND j.kind = 'dispatch'
       AND EXISTS (SELECT 1 FROM public.publish_attempts a WHERE a.action_id = j.action_id) THEN
      UPDATE public.jobs SET status = 'cancelled', lease_until = NULL, claim_token = NULL WHERE id = j.id;
      SELECT a.execution_status INTO exec FROM public.actions a WHERE a.id = j.action_id;
      IF exec = 'DISPATCHING' THEN
        INSERT INTO public.action_events (id, org_id, action_id, axis, from_status, to_status, actor_kind, actor_id, source, reason, occurred_at)
          VALUES (gen_random_uuid(), j.org_id, j.action_id, 'execution', 'DISPATCHING', 'UNKNOWN', 'system', NULL,
                  'claim_jobs', 'lease_expired', p_now);
      END IF;
      new_id := gen_random_uuid();
      INSERT INTO public.jobs (id, org_id, kind, action_id, status, run_after, lease_until, claim_token, claims)
        VALUES (new_id, j.org_id, 'reconcile', j.action_id, 'queued', p_now, NULL, NULL, 0);
      -- The reconcile job is handed out only to a worker that runs reconciles; otherwise it
      -- stays queued for one that does.
      IF NOT ('reconcile' = ANY(p_kinds)) THEN
        CONTINUE;
      END IF;
      UPDATE public.jobs SET status = 'claimed', lease_until = lease, claim_token = token, claims = 1 WHERE id = new_id;
      job_id := new_id; org_id := j.org_id; kind := 'reconcile'; action_id := j.action_id;
      claims := 1; claim_token := token;
    ELSE
      UPDATE public.jobs SET status = 'claimed', lease_until = lease, claim_token = token, claims = j.claims + 1 WHERE id = j.id;
      job_id := j.id; org_id := j.org_id; kind := j.kind; action_id := j.action_id;
      claims := j.claims + 1; claim_token := token;
    END IF;
    RETURN NEXT;
  END LOOP;
  PERFORM set_config('levyrail.job_change', 'off', true);
END
$$;
