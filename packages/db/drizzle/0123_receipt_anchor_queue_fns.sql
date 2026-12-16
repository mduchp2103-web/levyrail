-- ADR-023 §3, §6 "Jobs" (PR 3b-i of §10 item 3): the anchor queue's owner functions. The queue
-- (receipt_anchor_jobs, 0121) has RLS on, no policy and no grant; these functions are the only way a
-- runtime role touches it, and only levyrail_worker may call them. The jobs' own work (build, send,
-- check) and the functions that enqueue sends and checks with a state change come in PR 3b-ii/iii.
--
-- Shape (where §6 leaves it to C1):
-- * Times are the database's clock (clock_timestamp()), as the batch's cut is (§2.3): the worker
--   passes no time. A lease is clock_timestamp() + p_lease_seconds at the claim; a claim is live
--   while its lease is ahead of clock_timestamp().
-- * queue_anchor_build() keeps one build queued or claimed. It is due at 00:15 UTC (§3) of today if
--   no batch was cut at today's midnight yet, otherwise of tomorrow. It takes an advisory lock so two
--   callers never both insert (the partial unique index of 0121 would refuse the second anyway).
-- * claim_anchor_jobs hands out due queued jobs and claimed jobs whose lease ended, oldest
--   run_after first, with a new token each, never waiting on a row another transaction holds
--   (SKIP LOCKED), as claim_jobs does. A job whose lease ended is handed out again: an anchor_send
--   job must start by reading its recorded attempts (rule 5, §5.3: the attempt is recorded before
--   the send), which is the job's code (PR 4), not the queue's.
-- * A claim is checked by anchor_job_claim (internal, no grant): the job row FOR UPDATE, status
--   claimed, the token, a live lease. A failed check is 55P03 (lock_not_available), as
--   assert_job_claim (0013): the worker reads it as "claim gone".
-- * defer_anchor_job puts the job back with a later run_after (at most 7 days ahead), or ends it as
--   done when a job of the same key is already queued (the key of 0121's indexes: the batch and
--   chain for send and check alike, the kind for a build), as defer_job (0115) does for signing
--   jobs. An equal job queued between its check and its update gives the same result, not 23505.
-- * A build due on a day with nothing to build (no eligible signature, §2.2) is deferred to the
--   next 00:15 UTC by the job code (PR 4), never finished: queue_anchor_build would otherwise make
--   a new, already due build at once.
CREATE FUNCTION queue_anchor_build() RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  midnight timestamptz := pg_catalog.date_trunc('day', pg_catalog.clock_timestamp() AT TIME ZONE 'UTC')
                          AT TIME ZONE 'UTC';
  due timestamptz := midnight + interval '15 minutes';
  new_id uuid;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('receipt_anchor_build', 0));
  IF EXISTS (SELECT 1 FROM public.receipt_anchor_jobs j
              WHERE j.kind = 'anchor_build' AND j.status IN ('queued', 'claimed')) THEN
    RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM public.receipt_anchor_batches b WHERE b.cut_at >= midnight) THEN
    due := due + interval '1 day';
  END IF;
  new_id := pg_catalog.gen_random_uuid();
  INSERT INTO public.receipt_anchor_jobs (id, kind, status, run_after)
    VALUES (new_id, 'anchor_build', 'queued', due);
  RETURN new_id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION queue_anchor_build() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION queue_anchor_build() TO levyrail_worker;
--> statement-breakpoint
CREATE FUNCTION claim_anchor_jobs(p_limit integer, p_lease_seconds integer, p_kinds text[])
RETURNS TABLE (job_id uuid, kind text, batch_id uuid, chain text, claims integer, claim_token uuid,
               lease_until timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.receipt_anchor_jobs%ROWTYPE;
  now_ timestamptz := pg_catalog.clock_timestamp();
  lease timestamptz;
  token uuid;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100
     OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 1 AND 3600
     OR p_kinds IS NULL OR pg_catalog.cardinality(p_kinds) = 0
     OR pg_catalog.array_position(p_kinds, NULL) IS NOT NULL
     OR NOT (p_kinds <@ ARRAY['anchor_build', 'anchor_send', 'anchor_check']::text[]) THEN
    RAISE EXCEPTION 'claim_anchor_jobs: limit 1-100, lease 1-3600 s, known kinds only'
      USING ERRCODE = 'check_violation';
  END IF;
  lease := now_ + pg_catalog.make_interval(secs => p_lease_seconds);
  FOR j IN
    SELECT * FROM public.receipt_anchor_jobs x
     WHERE x.kind = ANY(p_kinds)
       AND ((x.status = 'queued' AND x.run_after <= now_)
         OR (x.status = 'claimed' AND x.lease_until <= now_))
     ORDER BY x.run_after, x.id
     LIMIT p_limit
     FOR UPDATE OF x SKIP LOCKED
  LOOP
    token := pg_catalog.gen_random_uuid();
    UPDATE public.receipt_anchor_jobs
       SET status = 'claimed', lease_until = lease, claim_token = token, claims = j.claims + 1
     WHERE id = j.id;
    job_id := j.id; kind := j.kind; batch_id := j.batch_id; chain := j.chain;
    claims := j.claims + 1; claim_token := token; lease_until := lease;
    RETURN NEXT;
  END LOOP;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION claim_anchor_jobs(integer, integer, text[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_anchor_jobs(integer, integer, text[]) TO levyrail_worker;
--> statement-breakpoint
-- The claim check of every anchor owner function (PR 3b-ii/iii too): the job row, locked.
CREATE FUNCTION anchor_job_claim(p_job uuid, p_claim uuid) RETURNS receipt_anchor_jobs
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.receipt_anchor_jobs%ROWTYPE;
BEGIN
  SELECT * INTO j FROM public.receipt_anchor_jobs WHERE id = p_job FOR UPDATE;
  IF NOT FOUND OR p_claim IS NULL OR j.status <> 'claimed' OR j.claim_token IS DISTINCT FROM p_claim
     OR j.lease_until <= pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'anchor job %: not a live claim for this token', p_job
      USING ERRCODE = 'lock_not_available';
  END IF;
  RETURN j;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION anchor_job_claim(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION finish_anchor_job(p_job uuid, p_claim uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM public.anchor_job_claim(p_job, p_claim);
  UPDATE public.receipt_anchor_jobs SET status = 'done', lease_until = NULL, claim_token = NULL
   WHERE id = p_job;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION finish_anchor_job(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION finish_anchor_job(uuid, uuid) TO levyrail_worker;
--> statement-breakpoint
CREATE FUNCTION defer_anchor_job(p_job uuid, p_claim uuid, p_run_after timestamptz) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.receipt_anchor_jobs%ROWTYPE;
BEGIN
  j := public.anchor_job_claim(p_job, p_claim);
  IF p_run_after IS NULL OR p_run_after <= pg_catalog.clock_timestamp()
     OR p_run_after > pg_catalog.clock_timestamp() + interval '7 days' THEN
    RAISE EXCEPTION 'defer_anchor_job: run_after must be in the next 7 days'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The queue's key (0121's partial unique indexes): (batch, chain) for send and check alike, the
  -- kind alone for a build.
  IF EXISTS (SELECT 1 FROM public.receipt_anchor_jobs q
              WHERE q.status = 'queued'
                AND CASE WHEN j.kind = 'anchor_build' THEN q.kind = 'anchor_build'
                         ELSE q.kind <> 'anchor_build' AND q.batch_id = j.batch_id
                              AND q.chain = j.chain END) THEN
    UPDATE public.receipt_anchor_jobs SET status = 'done', lease_until = NULL, claim_token = NULL
     WHERE id = p_job;
    RETURN 'done';
  END IF;
  BEGIN
    UPDATE public.receipt_anchor_jobs
       SET status = 'queued', lease_until = NULL, claim_token = NULL, run_after = p_run_after
     WHERE id = p_job;
  EXCEPTION WHEN unique_violation THEN
    -- An equal job was queued between the check and the update: the same outcome as above.
    UPDATE public.receipt_anchor_jobs SET status = 'done', lease_until = NULL, claim_token = NULL
     WHERE id = p_job;
    RETURN 'done';
  END;
  RETURN 'deferred';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION defer_anchor_job(uuid, uuid, timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION defer_anchor_job(uuid, uuid, timestamptz) TO levyrail_worker;
