CREATE INDEX "evidence_pack_sign_jobs_turn_idx" ON "evidence_pack_sign_jobs" USING btree ("org_id","run_after","id") WHERE "evidence_pack_sign_jobs"."status" = 'queued';--> statement-breakpoint
-- F16-7, F4-3: the orgs take turns in the pack queue (amends 0177). It was first in, first out over all
-- orgs, so one org's many downloads, or a day's anchoring (0184), held back the one pack another org waits
-- for. Now one claim takes a job of each org in turn, the orgs in a drawn order: by age, with more waiting
-- orgs than a pass has places, the oldest queues would take every pass. Within an org a claim that ran out
-- is first, then the oldest job, as before. The cost follows the number of waiting orgs, not the length of
-- the queue (evidence_pack_sign_jobs_turn_idx). What is done with a job is 0177's; so are the grants (REPLACE).
CREATE OR REPLACE FUNCTION claim_evidence_pack_sign_job(p_limit integer, p_lease_seconds integer)
RETURNS TABLE (job_id uuid, claim_token uuid, lease_until timestamptz, claims integer, org_id uuid,
               receipt_kind text, receipt_id uuid, audience text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  who uuid;
  turn uuid[];
  again uuid[];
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
  -- The orgs with a due job or a claim that ran out, in a drawn order. By steps over the index: the first
  -- entry of an org is its earliest job, so an org whose jobs are all put off costs this one step.
  WITH RECURSIVE waiting(org, first) AS (
    (SELECT q.org_id, q.run_after FROM public.evidence_pack_sign_jobs q
      WHERE q.status = 'queued' ORDER BY q.org_id, q.run_after LIMIT 1)
    UNION ALL
    SELECT n.org_id, n.run_after FROM waiting w CROSS JOIN LATERAL (
      SELECT q.org_id, q.run_after FROM public.evidence_pack_sign_jobs q
       WHERE q.status = 'queued' AND q.org_id > w.org ORDER BY q.org_id, q.run_after LIMIT 1) n
  )
  SELECT pg_catalog.array_agg(o.org ORDER BY pg_catalog.random()) INTO turn
    FROM (SELECT w.org FROM waiting w WHERE w.first <= now_
          UNION
          SELECT x.org_id FROM public.evidence_pack_sign_jobs x
           WHERE x.status = 'claimed' AND x.lease_until <= now_) o;
  -- One job of each org, then one more of each that had one, until p_limit are taken or none is left.
  WHILE turn IS NOT NULL LOOP
    again := NULL;
    FOREACH who IN ARRAY turn LOOP
      EXIT WHEN taken >= p_limit;
      SELECT * INTO j FROM public.evidence_pack_sign_jobs x
       WHERE x.org_id = who AND x.status = 'claimed' AND x.lease_until <= now_
       ORDER BY x.run_after, x.id LIMIT 1 FOR UPDATE SKIP LOCKED;
      IF NOT FOUND THEN
        SELECT * INTO j FROM public.evidence_pack_sign_jobs x
         WHERE x.org_id = who AND x.status = 'queued' AND x.run_after <= now_
           AND NOT EXISTS (SELECT 1 FROM public.evidence_pack_sign_jobs y
                            WHERE y.status = 'claimed' AND y.audience = x.audience
                              AND coalesce(y.action_id, y.verification_id) = coalesce(x.action_id, x.verification_id))
         ORDER BY x.run_after, x.id LIMIT 1 FOR UPDATE OF x SKIP LOCKED;
        CONTINUE WHEN NOT FOUND;
      END IF;
      taken := taken + 1;
      again := again || who;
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
    EXIT WHEN taken >= p_limit;
    turn := again;
  END LOOP;
END
$$;
