-- ADR-034 §4.2: an anchor is a row that a pack's lists cover, so a day's batch asks for the lists of every
-- receipt with a leaf in it: when the batch is built (the entry is there), when a chain's record becomes
-- final or unknown, and at each state of the day's timestamp. The other states of a chain all read as
-- pending (anchor_records), so they change no file and queue nothing.
-- One statement per event, however many leaves, in the event's own transaction (rule 3). It takes the job
-- rows by receipt and then by audience in the order of queue_evidence_packs (0178), so two of them, or one
-- and a change of a single receipt, never wait for each other in a circle. An erased org has no leaf.
CREATE FUNCTION evidence_packs_anchored() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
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
     WHERE w.who <> 'public' OR (SELECT p.public FROM public.receipt_publications p
                                  WHERE p.action_id = r.action_id ORDER BY p.seq DESC LIMIT 1)
     ORDER BY coalesce(r.action_id, r.verification_id), w.n
    ON CONFLICT (coalesce(action_id, verification_id), audience) WHERE status = 'queued'
    DO UPDATE SET run_after = LEAST(j.run_after, EXCLUDED.run_after);
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION evidence_packs_anchored() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER evidence_packs_anchored AFTER INSERT ON "receipt_anchor_events"
  FOR EACH ROW WHEN (NEW.state IN ('built', 'anchored', 'unknown')) EXECUTE FUNCTION evidence_packs_anchored();
--> statement-breakpoint
CREATE TRIGGER evidence_packs_anchored AFTER INSERT ON "receipt_anchor_timestamp_events"
  FOR EACH ROW EXECUTE FUNCTION evidence_packs_anchored();
