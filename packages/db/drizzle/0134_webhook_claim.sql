-- ADR-028 §2.5, step 3 (second half, the claim): a claim is the record of the attempt.
--
-- `claim_due_deliveries` of 0012 reclaimed a `claimed` row whose lease had ended (at-least-once).
-- That sends a webhook twice when a worker dies after the request left (rule 5). From here:
--  * a `claimed` row is never claimed again: when its lease has ended it is closed `unknown` with
--    `lease_lost`, and only a person's resend sends it again;
--  * the lease is 120 seconds, a constant of this function, never an argument (it must stay well
--    above the sender's 10-second deadline plus the event and vault reads);
--  * a delivery whose endpoint is no longer active is closed `failed` with `endpoint_inactive`,
--    and no request is made;
--  * at most 20 deliveries of one org are in flight, counted under a lock on the org, with the
--    org's candidates cut before the page limit so one org's backlog cannot starve the others.
--  * the time is the database's: the runtime role calls `claim_due_deliveries(limit)`, which reads
--    `clock_timestamp()` and passes it to `claim_due_deliveries_at(limit, now)`. The `_at` variant
--    has no grant (owner only; tests use it): a worker whose clock runs ahead cannot close
--    other workers' live claims as `lease_lost` or claim a retry before it is due.
-- The old function has another signature (it took the lease), so it is dropped, not replaced.
DROP FUNCTION IF EXISTS claim_due_deliveries(integer, timestamptz, integer);
--> statement-breakpoint
CREATE FUNCTION claim_due_deliveries_at(p_limit integer, p_now timestamptz)
RETURNS TABLE (delivery_id uuid, org_id uuid, outbox_event_id uuid, endpoint_id uuid, seq integer, attempt integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  c_lease_seconds CONSTANT integer := 120;
  c_in_flight CONSTANT integer := 20;
  -- Steps 1 and 2 close at most this many rows per call, so a long outage or a large endpoint
  -- switched off cannot make one claim a huge transaction; the rest is closed by the next calls.
  c_housekeeping CONSTANT integer := 500;
  d public.outbox_deliveries%ROWTYPE;
  cand uuid;
  new_id uuid;
  locked uuid[] := '{}';
  busy integer;
BEGIN
  -- The in-flight count below must see a claim that committed while this one waited for the
  -- lock: only a fresh snapshot per statement does (READ COMMITTED).
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'deliveries are claimed only in a READ COMMITTED transaction'
      USING ERRCODE = 'invalid_transaction_state';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_now IS NULL THEN
    RAISE EXCEPTION 'claim_due_deliveries_at: a limit of at least 1 and a time are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- 1. A lease that has ended is the worker saying nothing: `unknown`, never claimed again. The
  --    unique (event, endpoint, seq) key is the first-commit-wins guard against the worker's own
  --    late result at the same seq.
  FOR d IN
    SELECT o.* FROM public.outbox_deliveries o
    WHERE o.status = 'claimed' AND o.next_attempt_at <= p_now
      AND NOT EXISTS (SELECT 1 FROM public.outbox_deliveries n
                      WHERE n.outbox_event_id = o.outbox_event_id AND n.endpoint_id = o.endpoint_id AND n.seq > o.seq)
    ORDER BY o.next_attempt_at, o.id
    LIMIT c_housekeeping
    FOR UPDATE OF o SKIP LOCKED
  LOOP
    INSERT INTO public.outbox_deliveries (id, org_id, outbox_event_id, endpoint_id, seq, attempt, status, error, next_attempt_at, recorded_at)
      VALUES (gen_random_uuid(), d.org_id, d.outbox_event_id, d.endpoint_id, d.seq + 1, d.attempt,
              'unknown', 'lease_lost', NULL, p_now)
      ON CONFLICT ON CONSTRAINT outbox_deliveries_event_endpoint_seq_key DO NOTHING;
  END LOOP;

  -- 2. A due delivery whose endpoint was switched off is closed `failed`, with no request.
  FOR d IN
    SELECT o.* FROM public.outbox_deliveries o
    JOIN public.webhook_endpoints e ON e.id = o.endpoint_id
    WHERE o.status IN ('pending', 'retry') AND o.next_attempt_at <= p_now AND NOT e.active
      AND NOT EXISTS (SELECT 1 FROM public.outbox_deliveries n
                      WHERE n.outbox_event_id = o.outbox_event_id AND n.endpoint_id = o.endpoint_id AND n.seq > o.seq)
    ORDER BY o.next_attempt_at, o.id
    LIMIT c_housekeeping
    FOR UPDATE OF o SKIP LOCKED
  LOOP
    INSERT INTO public.outbox_deliveries (id, org_id, outbox_event_id, endpoint_id, seq, attempt, status, error, next_attempt_at, recorded_at)
      VALUES (gen_random_uuid(), d.org_id, d.outbox_event_id, d.endpoint_id, d.seq + 1, d.attempt,
              'failed', 'endpoint_inactive', NULL, p_now)
      ON CONFLICT ON CONSTRAINT outbox_deliveries_event_endpoint_seq_key DO NOTHING;
  END LOOP;

  -- 3. Claim, in due order across orgs. First the orgs that have a candidate are locked, one
  --    advisory lock each, in the order of their ids, so two claims never wait for each other in
  --    different orders; the cap is then counted under that lock. Each org's candidates are cut to
  --    what it may still take (the filter is before the page limit), and the exact count is taken
  --    again for every claim.
  FOR cand IN
    SELECT DISTINCT o.org_id AS id
    FROM public.outbox_deliveries o
    JOIN public.webhook_endpoints e ON e.id = o.endpoint_id
    WHERE o.status IN ('pending', 'retry') AND o.next_attempt_at <= p_now AND e.active
      AND NOT EXISTS (SELECT 1 FROM public.outbox_deliveries n
                      WHERE n.outbox_event_id = o.outbox_event_id AND n.endpoint_id = o.endpoint_id AND n.seq > o.seq)
    ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('outbox_deliveries:' || cand::text, 0));
    locked := locked || cand;
  END LOOP;
  FOR cand IN
    SELECT x.id FROM (
      SELECT o.id, o.org_id, o.next_attempt_at,
             row_number() OVER (PARTITION BY o.org_id ORDER BY o.next_attempt_at, o.id) AS rn
      FROM public.outbox_deliveries o
      JOIN public.webhook_endpoints e ON e.id = o.endpoint_id
      WHERE o.status IN ('pending', 'retry') AND o.next_attempt_at <= p_now AND e.active
        -- Only an org whose lock this claim holds: the two scans are separate statements, and an
        -- org that became due between them has no lock here.
        AND o.org_id = ANY (locked)
        AND NOT EXISTS (SELECT 1 FROM public.outbox_deliveries n
                        WHERE n.outbox_event_id = o.outbox_event_id AND n.endpoint_id = o.endpoint_id AND n.seq > o.seq)
    ) x
    WHERE x.rn <= c_in_flight - (SELECT count(*) FROM public.outbox_deliveries f
                                 WHERE f.org_id = x.org_id AND f.status = 'claimed' AND f.next_attempt_at > p_now
                                   AND NOT EXISTS (SELECT 1 FROM public.outbox_deliveries n
                                                   WHERE n.outbox_event_id = f.outbox_event_id AND n.endpoint_id = f.endpoint_id AND n.seq > f.seq))
    ORDER BY x.next_attempt_at, x.id
    LIMIT p_limit
  LOOP
    SELECT o.* INTO d FROM public.outbox_deliveries o WHERE o.id = cand
      FOR UPDATE OF o SKIP LOCKED;
    CONTINUE WHEN NOT FOUND;
    -- The row may have been superseded, or its endpoint switched off, since the scan.
    CONTINUE WHEN d.status NOT IN ('pending', 'retry')
      OR EXISTS (SELECT 1 FROM public.outbox_deliveries n
                 WHERE n.outbox_event_id = d.outbox_event_id AND n.endpoint_id = d.endpoint_id AND n.seq > d.seq)
      OR NOT EXISTS (SELECT 1 FROM public.webhook_endpoints e WHERE e.id = d.endpoint_id AND e.active);
    SELECT count(*) INTO busy FROM public.outbox_deliveries f
      WHERE f.org_id = d.org_id AND f.status = 'claimed' AND f.next_attempt_at > p_now
        AND NOT EXISTS (SELECT 1 FROM public.outbox_deliveries n
                        WHERE n.outbox_event_id = f.outbox_event_id AND n.endpoint_id = f.endpoint_id AND n.seq > f.seq);
    CONTINUE WHEN busy >= c_in_flight;
    INSERT INTO public.outbox_deliveries (id, org_id, outbox_event_id, endpoint_id, seq, attempt, status, next_attempt_at, recorded_at)
      VALUES (gen_random_uuid(), d.org_id, d.outbox_event_id, d.endpoint_id, d.seq + 1, d.attempt + 1,
              'claimed', p_now + make_interval(secs => c_lease_seconds), p_now)
      ON CONFLICT ON CONSTRAINT outbox_deliveries_event_endpoint_seq_key DO NOTHING
      RETURNING id INTO new_id;
    IF new_id IS NOT NULL THEN
      delivery_id := new_id; org_id := d.org_id; outbox_event_id := d.outbox_event_id;
      endpoint_id := d.endpoint_id; seq := d.seq + 1; attempt := d.attempt + 1;
        RETURN NEXT;
    END IF;
    new_id := NULL;
  END LOOP;
END
$$;
--> statement-breakpoint
CREATE FUNCTION claim_due_deliveries(p_limit integer)
RETURNS TABLE (delivery_id uuid, org_id uuid, outbox_event_id uuid, endpoint_id uuid, seq integer, attempt integer)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT * FROM public.claim_due_deliveries_at(p_limit, clock_timestamp())
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION claim_due_deliveries_at(integer, timestamptz), claim_due_deliveries(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_due_deliveries(integer) TO levyrail_app;
