-- ADR-035 §4 (PR 2 of §10, second part): the build job queues the timestamp of the batch it built,
-- and the timestamp job reads what it asks for: two owner functions, EXECUTE for levyrail_worker
-- only. And the ops series: record_anchor_timestamp_manual(batch), EXECUTE for levyrail_ops only.
-- No table changes (0164 has them).
--
-- * enqueue_anchor_timestamp(job, claim, batch): under the live claim of an anchor_build job
--   (anchor_build_claim, 0126, the claim check of record_anchor_batch), queues the batch's
--   anchor_timestamp job, due now, and returns its id. The worker calls it with the id that
--   record_anchor_batch returned, in one explicit transaction with it, when LEVYRAIL_TSA_URL is
--   set (§4 Jobs): the batch and its job commit together or neither does (rule 3).
-- * anchor_timestamp_input(job, claim): under the live claim of an anchor_timestamp job
--   (anchor_timestamp_claim, 0164, which takes the batch's advisory lock), one row: the batch's
--   root, its built_at (the value settle_anchor_timestamp compares gen_time with, §3.3 6), and its
--   open attempt's number and nonce, or two nulls when none is open. Only the last attempt is ever
--   open (0164), so there is at most one.
--
-- * record_anchor_timestamp_manual(batch) (§4): after the batch's latest event is failed (its
--   series of 5 ended without a token), starts a new series: an ops event, pending, whose attempt
--   is the batch's last attempt, and a queued anchor_timestamp job due now, in one transaction
--   (rule 3). Returns the new job's id. The series' attempts are recorded by the worker under that
--   job's claim; record_anchor_timestamp_attempt (0164) counts them from the latest ops event and
--   writes them made_by ops. It takes no person and writes none (made_by is the closed code ops):
--   the ops script prints who ran it (§4). It takes the batch's advisory lock
--   (receipt_anchor_timestamp:<batch>, 0164), as the settle path does, so its seq cannot collide
--   with a settle's. EXECUTE to levyrail_ops (0046) only, never levyrail_app or levyrail_worker.
--
-- C1 choices (the ADR is silent):
-- * One refusal for the manual series, its own SQLSTATE: LRA13 anchor_timestamp_manual_refused,
--   DETAIL a closed code:
--     no_batch    the batch is null or does not exist;
--     not_failed  the batch has no event yet, or its latest event is pending or stamped (a series
--                 is running, or the batch is stamped). Nothing is written then.
-- * One refusal for enqueue, its own SQLSTATE in class LRA (0125, after 0164's LRA08 to LRA11):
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
-- * The enqueue takes the batch's advisory lock (receipt_anchor_timestamp:<batch>, 0164) before it
--   looks for the batch's job and attempts, so an attempt cannot slip between check and insert;
--   the build job's row lock (anchor_job_claim) serialises two enqueues by the same job, and
--   receipt_anchor_jobs_one_queued_timestamp (0164) any other. A batch row never changes, so its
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
--> statement-breakpoint
CREATE FUNCTION record_anchor_timestamp_manual(p_batch uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  e public.receipt_anchor_timestamp_events%ROWTYPE;
  new_id uuid := pg_catalog.gen_random_uuid();
BEGIN
  IF p_batch IS NULL OR NOT EXISTS (SELECT 1 FROM public.receipt_anchor_batches b WHERE b.id = p_batch) THEN
    RAISE EXCEPTION 'anchor_timestamp_manual_refused' USING ERRCODE = 'LRA13', DETAIL = 'no_batch';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('receipt_anchor_timestamp:' || p_batch::text, 0));
  SELECT * INTO e FROM public.receipt_anchor_timestamp_events x
   WHERE x.batch_id = p_batch ORDER BY x.seq DESC LIMIT 1;
  IF NOT FOUND OR e.state <> 'failed' THEN
    RAISE EXCEPTION 'anchor_timestamp_manual_refused' USING ERRCODE = 'LRA13', DETAIL = 'not_failed';
  END IF;
  INSERT INTO public.receipt_anchor_timestamp_events (id, batch_id, seq, state, attempt, made_by)
    VALUES (pg_catalog.gen_random_uuid(), p_batch, e.seq + 1, 'pending',
            (SELECT max(t.attempt) FROM public.receipt_anchor_timestamps t WHERE t.batch_id = p_batch),
            'ops');
  INSERT INTO public.receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after)
    VALUES (new_id, 'anchor_timestamp', p_batch, NULL, 'queued', pg_catalog.clock_timestamp());
  RETURN new_id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION record_anchor_timestamp_manual(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION record_anchor_timestamp_manual(uuid) TO levyrail_ops;
