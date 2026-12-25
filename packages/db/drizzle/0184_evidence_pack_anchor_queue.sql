-- ADR-034 §4.2: an anchor is a row that a pack's lists cover, so a day's batch asks for the lists of every
-- receipt with a leaf in it: when it is built (the entry is there), and when what a reader is told of a chain
-- or of the day's timestamp changes (anchor_records: a chain is pending, anchored or unknown). A change back
-- from unknown to pending counts; a new attempt that leaves it pending does not, since a queued list takes the
-- signature off the pack until it is signed again.
-- The timestamp's first job has no event: it is queued in the build's own transaction (0165), and reads as
-- pending from there, so the build has asked already. A job queued later for an older batch (0165 allows
-- one for a batch that has none) asks for nothing: the next download sees the change and asks (0177).
-- One statement per event, however many leaves, in the event's own transaction (rule 3). It takes the job
-- rows by receipt and then by audience in the order of queue_evidence_packs (0177), so two of them, or one
-- and a change of a single receipt, never wait for each other in a circle. An erased org has no leaf.
-- GUARD: receipts of a day x 0.16 ms (measured at 200,000: 32 s) must stay far below ANCHOR_LEASE_SECONDS
-- (300 s, apps/worker/src/anchor-pass.ts), the lease these events are written under. The batch's cap of 2^20
-- leaves would take about 170 s. Whoever raises the cap or shortens the lease does issue #2292 first.
--
-- What a reader is told of an event's state, as anchor_records (0183) says it.
CREATE FUNCTION anchor_state_shown(p_table text, p_state text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE WHEN p_table = 'receipt_anchor_events' AND p_state NOT IN ('anchored', 'unknown') THEN 'pending'
              ELSE p_state END
$$;
--> statement-breakpoint
CREATE FUNCTION evidence_packs_anchored() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  before_ text;
BEGIN
  IF NEW.state <> 'built' THEN
    IF TG_TABLE_NAME = 'receipt_anchor_events' THEN
      SELECT e.state INTO before_ FROM public.receipt_anchor_events e
       WHERE e.batch_id = NEW.batch_id AND e.chain = NEW.chain AND e.seq < NEW.seq
       ORDER BY e.seq DESC LIMIT 1;
    ELSE
      SELECT e.state INTO before_ FROM public.receipt_anchor_timestamp_events e
       WHERE e.batch_id = NEW.batch_id AND e.seq < NEW.seq ORDER BY e.seq DESC LIMIT 1;
    END IF;
    IF public.anchor_state_shown(TG_TABLE_NAME, NEW.state)
       = public.anchor_state_shown(TG_TABLE_NAME, coalesce(before_, 'pending')) THEN
      RETURN NULL;
    END IF;
  END IF;
  -- the receipts' rows first, then the job rows, as queue_evidence_packs: a writer that holds one of these
  -- receipts FOR UPDATE and then queues its lists would otherwise wait for this day, and this day for it
  PERFORM 1 FROM public.actions a
    WHERE a.id IN (SELECT l.action_id FROM public.receipt_anchor_leaves l WHERE l.batch_id = NEW.batch_id
                   UNION
                   SELECT c.action_id FROM public.confirmation_anchor_leaves l
                     JOIN public.receipt_confirmations c ON c.id = l.confirmation_id WHERE l.batch_id = NEW.batch_id)
    ORDER BY a.id FOR KEY SHARE;
  PERFORM 1 FROM public.verifications v
    WHERE v.id IN (SELECT l.verification_id FROM public.verification_anchor_leaves l WHERE l.batch_id = NEW.batch_id
                   UNION
                   SELECT c.verification_id FROM public.confirmation_anchor_leaves l
                     JOIN public.receipt_confirmations c ON c.id = l.confirmation_id WHERE l.batch_id = NEW.batch_id)
    ORDER BY v.id FOR KEY SHARE;
  INSERT INTO public.evidence_pack_sign_jobs AS j (id, org_id, action_id, verification_id, audience, run_after, created_at)
    SELECT pg_catalog.gen_random_uuid(), r.org_id, r.action_id, r.verification_id, w.who,
           pg_catalog.clock_timestamp(), pg_catalog.clock_timestamp()
      FROM (SELECT l.org_id, l.action_id, NULL::uuid AS verification_id
              FROM public.receipt_anchor_leaves l WHERE l.batch_id = NEW.batch_id
            UNION
            SELECT l.org_id, NULL, l.verification_id
              FROM public.verification_anchor_leaves l WHERE l.batch_id = NEW.batch_id
            UNION
            SELECT c.org_id, c.action_id, c.verification_id
              FROM public.confirmation_anchor_leaves l
              JOIN public.receipt_confirmations c ON c.id = l.confirmation_id
             WHERE l.batch_id = NEW.batch_id) r
      CROSS JOIN pg_catalog.unnest(ARRAY['private', 'private_withheld', 'public']) WITH ORDINALITY w(who, n)
     WHERE public.evidence_pack_signable(r.action_id, r.verification_id)
       AND (w.who <> 'public' OR (SELECT p.public FROM public.receipt_publications p
                                   WHERE p.action_id = r.action_id ORDER BY p.seq DESC LIMIT 1))
     ORDER BY coalesce(r.action_id, r.verification_id), w.n
    ON CONFLICT (coalesce(action_id, verification_id), audience) WHERE status = 'queued'
    DO UPDATE SET run_after = LEAST(j.run_after, EXCLUDED.run_after);
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION evidence_packs_anchored(), anchor_state_shown(text, text) FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER evidence_packs_anchored AFTER INSERT ON "receipt_anchor_events"
  FOR EACH ROW EXECUTE FUNCTION evidence_packs_anchored();
--> statement-breakpoint
CREATE TRIGGER evidence_packs_anchored AFTER INSERT ON "receipt_anchor_timestamp_events"
  FOR EACH ROW EXECUTE FUNCTION evidence_packs_anchored();
