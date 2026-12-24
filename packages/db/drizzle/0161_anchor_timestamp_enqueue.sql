-- ADR-035 §4 (PR 2 of §10, second part): the build job queues the timestamp of the batch it built,
-- and the timestamp job reads what it asks for. Two owner functions, EXECUTE for levyrail_worker
-- only. No table changes (0160 has them). The ops series (record_anchor_timestamp_manual) follows
-- in its own migration.
--
-- * enqueue_anchor_timestamp(job, claim, batch): under the live claim of an anchor_build job
--   (anchor_build_claim, 0126, the claim check of record_anchor_batch), queues the batch's
--   anchor_timestamp job, due now, and returns its id. The worker calls it with the id that
--   record_anchor_batch returned, in one explicit transaction with it, when LEVYRAIL_TSA_URL is
--   set (§4 Jobs): the batch and its job commit together or neither does (rule 3).
-- * anchor_timestamp_input(job, claim): under the live claim of an anchor_timestamp job
--   (anchor_timestamp_claim, 0160, which takes the batch's advisory lock), one row: the batch's
--   root, its built_at (the value settle_anchor_timestamp compares gen_time with, §3.3 6), and its
--   open attempt's number and nonce, or two nulls when none is open. Only the last attempt is ever
--   open (0160), so there is at most one.
--
-- C1 choices (the ADR is silent):
-- * One refusal for enqueue, its own SQLSTATE in class LRA (0125, after 0160's LRA08 to LRA11):
--   LRA12 anchor_timestamp_enqueue_refused, DETAIL a closed code:
--     not_this_build  the batch is null, does not exist, or its build_job_id is not the claimed job;
--     already_asked   the batch has an anchor_timestamp job (any status) or a timestamp attempt.
--   Both mean a bug or a replay in the worker; nothing is written.
-- * "Built by that job" is any batch that job row ever built: the build job is one row, deferred
--   and claimed again each day (0123), so build_job_id = the job matches its earlier batches too.
--   Under a live build claim the worker may therefore queue a stamp for an older batch that has no
--   timestamp job or attempt (for example one built while LEVYRAIL_TSA_URL was unset). That is
--   §4's rule as written; calling it in the transaction of record_anchor_batch is the caller's
--   duty (packages/db enqueueAnchorTimestamp), not checked here. A claim that is not live is
--   55P03 and a job of another kind check_violation, as everywhere in the anchor queue.
-- * The enqueue writes the job row only, no state event: §4's receipt function reads "pending"
--   from the job when the batch has no event yet, and receipt_anchor_timestamp_events' attempt is
--   a foreign key to an attempt, which does not exist before the first request.
-- * The enqueue takes the batch's advisory lock (receipt_anchor_timestamp:<batch>, 0160) before it
--   looks for the batch's job and attempts, so an attempt cannot slip between check and insert;
--   the build job's row lock (anchor_job_claim) serialises two enqueues by the same job, and
--   receipt_anchor_jobs_one_queued_timestamp (0160) any other. A batch row never changes, so its
--   build_job_id is checked before the lock. The lock is defence in depth: no function can make an
--   attempt without an anchor_timestamp job, which the job check already sees, so it is not
--   reachable today.
CREATE FUNCTION enqueue_anchor_timestamp(p_job uuid, p_claim uuid, p_batch uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.receipt_anchor_jobs%ROWTYPE;
  new_id uuid := pg_catalog.gen_random_uuid();
BEGIN
  j := public.anchor_build_claim(p_job, p_claim);
  IF NOT EXISTS (SELECT 1 FROM public.receipt_anchor_batches b
                  WHERE b.id = p_batch AND b.build_job_id = j.id) THEN
    RAISE EXCEPTION 'anchor_timestamp_enqueue_refused' USING ERRCODE = 'LRA12',
      DETAIL = 'not_this_build';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('receipt_anchor_timestamp:' || p_batch::text, 0));
  IF EXISTS (SELECT 1 FROM public.receipt_anchor_jobs q
              WHERE q.batch_id = p_batch AND q.kind = 'anchor_timestamp')
     OR EXISTS (SELECT 1 FROM public.receipt_anchor_timestamps t WHERE t.batch_id = p_batch) THEN
    RAISE EXCEPTION 'anchor_timestamp_enqueue_refused' USING ERRCODE = 'LRA12',
      DETAIL = 'already_asked';
  END IF;
  INSERT INTO public.receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after)
    VALUES (new_id, 'anchor_timestamp', p_batch, NULL, 'queued', pg_catalog.clock_timestamp());
  RETURN new_id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION enqueue_anchor_timestamp(uuid, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION enqueue_anchor_timestamp(uuid, uuid, uuid) TO levyrail_worker;
--> statement-breakpoint
CREATE FUNCTION anchor_timestamp_input(p_job uuid, p_claim uuid)
RETURNS TABLE (root bytea, built_at timestamptz, open_attempt integer, open_nonce bytea)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.receipt_anchor_jobs%ROWTYPE;
BEGIN
  j := public.anchor_timestamp_claim(p_job, p_claim);
  RETURN QUERY
    SELECT b.root, b.built_at, t.attempt, t.nonce
      FROM public.receipt_anchor_batches b
      LEFT JOIN public.receipt_anchor_timestamps t ON t.batch_id = b.id AND t.outcome IS NULL
     WHERE b.id = j.batch_id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION anchor_timestamp_input(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION anchor_timestamp_input(uuid, uuid) TO levyrail_worker;
