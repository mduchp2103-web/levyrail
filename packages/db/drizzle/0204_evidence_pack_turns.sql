CREATE INDEX "evidence_pack_sign_jobs_turn_idx" ON "evidence_pack_sign_jobs" USING btree ("org_id","run_after","id") WHERE "evidence_pack_sign_jobs"."status" = 'queued';--> statement-breakpoint
-- F16-7, F4-3: the orgs take turns in the pack queue (amends 0177). It was first in, first out over all
-- orgs, so one org's many downloads, or a day's anchoring (0184), held back the one pack another org waits
-- for. Now: first a claim whose lease ran out; then the oldest due job of each org, the orgs in a drawn
-- order; then the second of each, and so on. Drawn, not by age: with more waiting orgs than a pass has
-- places, the oldest queues would otherwise take every pass. Within an org the oldest is first, as before.
-- The orgs are found by steps over evidence_pack_sign_jobs_turn_idx, so the cost follows the number of
-- waiting orgs and not the length of the queue. Twice p_limit of each: some may be locked by a change under
-- way. Everything after the read is 0177's; so are the grants (REPLACE).
CREATE OR REPLACE FUNCTION claim_evidence_pack_sign_job(p_limit integer, p_lease_seconds integer)
RETURNS TABLE (job_id uuid, claim_token uuid, lease_until timestamptz, claims integer, org_id uuid,
               receipt_kind text, receipt_id uuid, audience text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  c record;
  j public.evidence_pack_sign_jobs%ROWTYPE;
  taken integer := 0;
  now_ timestamptz := pg_catalog.clock_timestamp();
  lease timestamptz;
  token uuid;
  lapsed integer;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100
     OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 1 AND 600 THEN
    RAISE EXCEPTION 'claim_evidence_pack_sign_job: limit 1-100, lease 1-600 s' USING ERRCODE = 'check_violation';
  END IF;
  lease := now_ + pg_catalog.make_interval(secs => p_lease_seconds);
  FOR c IN
    WITH RECURSIVE waiting(org) AS (
      (SELECT q.org_id FROM public.evidence_pack_sign_jobs q WHERE q.status = 'queued' ORDER BY q.org_id LIMIT 1)
      UNION ALL
      SELECT (SELECT q.org_id FROM public.evidence_pack_sign_jobs q
               WHERE q.status = 'queued' AND q.org_id > w.org ORDER BY q.org_id LIMIT 1)
        FROM waiting w WHERE w.org IS NOT NULL
    ), due AS (
      SELECT x.id, 0::bigint AS turn, x.run_after FROM public.evidence_pack_sign_jobs x
       WHERE x.status = 'claimed' AND x.lease_until <= now_
      UNION ALL
      SELECT o.id, row_number() OVER (PARTITION BY w.org ORDER BY o.run_after, o.id), NULL
        FROM waiting w CROSS JOIN LATERAL (
          SELECT x.id, x.run_after FROM public.evidence_pack_sign_jobs x
           WHERE x.status = 'queued' AND x.org_id = w.org AND x.run_after <= now_
             AND NOT EXISTS (SELECT 1 FROM public.evidence_pack_sign_jobs y
                              WHERE y.status = 'claimed' AND y.audience = x.audience
                                AND coalesce(y.action_id, y.verification_id) = coalesce(x.action_id, x.verification_id))
           ORDER BY x.run_after, x.id LIMIT 2 * p_limit) o
    )
    SELECT d.id FROM due d ORDER BY d.turn, d.run_after, pg_catalog.random()
  LOOP
    EXIT WHEN taken >= p_limit;
    -- read again under its lock: another worker may have it, or have ended it, since
    SELECT * INTO j FROM public.evidence_pack_sign_jobs x
     WHERE x.id = c.id AND ((x.status = 'claimed' AND x.lease_until <= now_)
                         OR (x.status = 'queued' AND x.run_after <= now_))
     FOR UPDATE SKIP LOCKED;
    CONTINUE WHEN NOT FOUND;
    taken := taken + 1;
    lapsed := CASE WHEN j.status = 'claimed' THEN 1 ELSE 0 END;
    -- an erased org's job, or one whose lease lapsed 10 times: ended, never handed out
    IF j.lapses + lapsed >= 10
       OR EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = j.org_id) THEN
      UPDATE public.evidence_pack_sign_jobs x
         SET status = 'cancelled', lease_until = NULL, claim_token = NULL, lapses = j.lapses + lapsed
       WHERE x.id = j.id;
      CONTINUE;
    END IF;
    token := pg_catalog.gen_random_uuid();
    BEGIN
      UPDATE public.evidence_pack_sign_jobs x
         SET status = 'claimed', lease_until = lease, claim_token = token, claims = j.claims + 1,
             lapses = j.lapses + lapsed
       WHERE x.id = j.id;
    EXCEPTION WHEN unique_violation THEN
      CONTINUE; -- another worker claimed this receipt and audience since the read above
    END;
    job_id := j.id; claim_token := token; lease_until := lease; claims := j.claims + 1; org_id := j.org_id;
    receipt_kind := CASE WHEN j.action_id IS NULL THEN 'verification' ELSE 'action' END;
    receipt_id := coalesce(j.action_id, j.verification_id); audience := j.audience;
    RETURN NEXT;
  END LOOP;
END
$$;
