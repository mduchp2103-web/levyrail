CREATE TABLE "kill_switch_events_progress" (
	"switch_id" uuid PRIMARY KEY NOT NULL,
	"last_org" uuid,
	"done" boolean DEFAULT false NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- ADR-028 §2.2 (amended 18/12, accepted levyrail-ops #4 7843229459) and §6 steps 3 and 5: the
-- outbox event of a kill switch change is written by the worker, from the `kill_switches` row,
-- never by the setter. The row is the record and commits with the change; a row with no
-- completion mark is the job (hard rule 3). No setter, trigger or lock order changes: the setter
-- stays as fast as ADR-008 §2.5 wants, and no outbox row is written while it holds the switch's
-- gate or hold rows (the erasure guard of an outbox insert then could not take an org's erasure
-- rows after them: ADR-010 §2.8).
--
-- The table holds org ids (the cursor of a global switch), so row-level security is on, with no
-- policy, and no role but the owner has any privilege: the function below is the only way in.
ALTER TABLE "kill_switch_events_progress" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON "kill_switch_events_progress" FROM PUBLIC;
--> statement-breakpoint
-- Every change that exists now is complete: an old switch is never sent to an endpoint made
-- later (§2.2, "an endpoint made later never receives earlier events").
INSERT INTO "kill_switch_events_progress" ("switch_id", "done") SELECT "id", true FROM "kill_switches";
--> statement-breakpoint
-- One call is one transaction: it writes the events of at most p_limit orgs (1 to 100, a larger
-- value is refused, not clamped) for the oldest change that is not complete and not held by
-- another worker, moves that change's cursor in the same transaction, and answers whether it found
-- a change to work on. `false` means "nothing claimable now", not "nothing will ever be left": a
-- change another worker is claiming, or one whose progress row a concurrent call is creating, can
-- show up on the next call. The worker calls it until it answers false, and again on every poll.
--
-- Which orgs: an `org` or `api_key` change reaches the org of the row; a `global` change reaches
-- every org, in ascending org id after the cursor. An org is reached only if it has an active
-- endpoint that lists `kill_switch.changed` (exactly, never `*`) and that was made at or before
-- the change; one event per such org, with its pending delivery per such endpoint, all in that
-- org's own rows. The event id carries the org id, so a repeat of the same call stores nothing
-- (ON CONFLICT) and a receiver of two orgs gets two distinct ids (AC-E4). A change of a sandbox
-- key reaches nobody (ADR-014). An erased org has no active endpoint.
--
-- Locks: the progress row (FOR UPDATE SKIP LOCKED, so two workers never write one batch twice)
-- and, through the outbox insert, each org's erasure pass, orgs in ascending id. No
-- kill_switch_locks or kill_switch_gates row is ever taken here, so no kill-switch row is held
-- before an erasure row.
CREATE FUNCTION store_kill_switch_events(p_limit integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  sid uuid;
  lastorg uuid;
  k public.kill_switches%ROWTYPE;
  o uuid;
  n integer := 0;
  at timestamptz := statement_timestamp();
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
    RAISE EXCEPTION 'store_kill_switch_events: the limit is 1 to 100' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- The oldest change that has no progress row yet gets one. A second worker waits for the first
  -- one's commit and then does nothing.
  INSERT INTO public.kill_switch_events_progress (switch_id)
    SELECT c.id FROM public.kill_switches c
     WHERE NOT EXISTS (SELECT 1 FROM public.kill_switch_events_progress q WHERE q.switch_id = c.id)
     ORDER BY c.seq LIMIT 1
    ON CONFLICT (switch_id) DO NOTHING;
  SELECT q.switch_id, q.last_org INTO sid, lastorg
    FROM public.kill_switch_events_progress q JOIN public.kill_switches c ON c.id = q.switch_id
   WHERE NOT q.done ORDER BY c.seq LIMIT 1 FOR UPDATE OF q SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  SELECT * INTO k FROM public.kill_switches WHERE id = sid;
  IF k.scope = 'api_key'
     AND EXISTS (SELECT 1 FROM public.api_keys a WHERE a.id = k.api_key_id AND a.sandbox) THEN
    UPDATE public.kill_switch_events_progress SET done = true WHERE switch_id = sid;
    RETURN true;
  END IF;
  FOR o IN
    SELECT w.org_id FROM public.webhook_endpoints w
     WHERE w.active AND 'kill_switch.changed' = ANY (w.event_types)
       AND w.created_at <= k.occurred_at
       AND (k.scope = 'global' OR w.org_id = k.org_id)
       AND (lastorg IS NULL OR w.org_id > lastorg)
     GROUP BY w.org_id ORDER BY w.org_id LIMIT p_limit
  LOOP
    n := n + 1;
    lastorg := o;
    -- The org's erasure pass comes first (ADR-010 §2.8): when the org is being erased, this takes
    -- its gate, waits for the erasure to finish, and an erased org stores nothing. The endpoints
    -- below are read after it, in the same statement as the insert.
    IF public.erasure_pass(o) IS NOT NULL THEN
      CONTINUE;
    END IF;
    WITH t AS (
      SELECT w.id FROM public.webhook_endpoints w
       WHERE w.org_id = o AND w.active AND 'kill_switch.changed' = ANY (w.event_types)
         AND w.created_at <= k.occurred_at),
    e AS (
      INSERT INTO public.outbox_events (id, org_id, event, created_at)
        SELECT gen_random_uuid(), o, jsonb_build_object(
          'schema', 'levyrail.webhook.v1',
          'id', 'kill_switch:' || k.id::text || ':' || o::text,
          'type', 'kill_switch.changed',
          -- Microseconds (.US), not the ledger's milliseconds: an off then on within one millisecond stay distinct.
          'occurred_at', to_char(k.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          'kill_switch_id', k.id,
          'scope', k.scope,
          'state', k.state), at
         WHERE EXISTS (SELECT 1 FROM t)
        ON CONFLICT (org_id, ((event ->> 'id'))) DO NOTHING
        RETURNING id)
    INSERT INTO public.outbox_deliveries (id, org_id, outbox_event_id, endpoint_id, seq, attempt,
        status, next_attempt_at, recorded_at)
      SELECT gen_random_uuid(), o, e.id, t.id, 0, 0, 'pending', at, at FROM e CROSS JOIN t;
  END LOOP;
  UPDATE public.kill_switch_events_progress
     SET last_org = lastorg, done = (n < p_limit) WHERE switch_id = sid;
  RETURN true;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION store_kill_switch_events(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION store_kill_switch_events(integer) TO levyrail_worker;
