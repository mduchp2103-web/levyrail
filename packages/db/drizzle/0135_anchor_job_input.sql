-- ADR-023 §5.3, §6.1 (PR 4d, the send and check jobs): anchor_job_input, the one read the two jobs
-- need. receipt_anchor_attempts has row-level security with no policy and no grant (§6.1), so the
-- worker cannot list a job's attempts itself; this owner function does, behind the job's claim.
-- It writes nothing and changes no table, grant or receipt meaning. The claim check takes the
-- job row FOR UPDATE (anchor_job_claim), so it runs in a read-write transaction and waits behind a
-- concurrent state change of the same job; it takes no other lock.
-- * Only levyrail_worker runs it, with a live claim of an anchor_send or anchor_check job
--   (anchor_job_claim, 0123: 55P03 when gone). A build job is check_violation. The batch and the
--   chain come from the job, never from a parameter.
-- * It returns the batch's record fields (period, tree_size, root: what the record of §5.1 holds)
--   and the (batch, chain)'s attempts that are not final (anchor_attempt_final, 0125), oldest
--   first, one row each, with last_state: the state of the latest event about that attempt (null
--   when there is none yet). With none, one row with the batch fields and the attempt columns null.
--   anchored is true when the (batch, chain) already has an anchored event: there is then nothing
--   to send or read, and no attempt row follows (anchor_attempt_final is true for every attempt of
--   an anchored (batch, chain)).
-- * The send job reads it first: a non-final attempt means a send job was reclaimed after
--   recording it, so the job records sent (p_sent false) on the latest listed attempt and never
--   sends again (rule 5). If that sent is refused (23514: the attempt has an event already), the
--   job only finishes; it still never sends. The
--   check job reads the attempts' transaction ids, and on Base the nonce and the record time (the
--   24-hour clock of unknown), on Solana the last valid block height. last_state tells it an
--   attempt is unknown already, so it writes unknown once and goes on reading (§5.3 item 4).
-- * raw_tx is not returned: no job sends recorded bytes again (a rebroadcast is a person's step,
--   §5.3 item 4).
CREATE FUNCTION anchor_job_input(p_job uuid, p_claim uuid)
RETURNS TABLE (chain text, period date, tree_size integer, root bytea, anchored boolean,
  attempt_id uuid, attempt integer, from_address text, tx_id text, nonce bigint,
  last_valid_block_height bigint, recorded_at timestamptz, sent_at timestamptz, last_state text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.receipt_anchor_jobs%ROWTYPE;
BEGIN
  j := public.anchor_job_claim(p_job, p_claim);
  IF j.kind NOT IN ('anchor_send', 'anchor_check') THEN
    RAISE EXCEPTION 'anchor_job_input: an anchor_send or anchor_check job' USING ERRCODE = 'check_violation';
  END IF;
  RETURN QUERY
    WITH b AS (
      SELECT x.period AS b_period, x.tree_size AS b_size, x.root AS b_root,
             EXISTS (SELECT 1 FROM public.receipt_anchor_events e
                      WHERE e.batch_id = x.id AND e.chain = j.chain AND e.state = 'anchored') AS b_done
        FROM public.receipt_anchor_batches x WHERE x.id = j.batch_id
    ), o AS (
      SELECT a.id AS o_id, a.attempt AS o_attempt, a.from_address AS o_from, a.tx_id AS o_tx,
             a.nonce AS o_nonce, a.last_valid_block_height AS o_height, a.recorded_at AS o_recorded,
             a.sent_at AS o_sent,
             (SELECT e.state FROM public.receipt_anchor_events e
               WHERE e.batch_id = a.batch_id AND e.chain = a.chain AND e.attempt_id = a.id
               ORDER BY e.seq DESC LIMIT 1) AS o_state
        FROM public.receipt_anchor_attempts a
       WHERE a.batch_id = j.batch_id AND a.chain = j.chain
         AND NOT public.anchor_attempt_final(a.id)
    )
    SELECT j.chain, b.b_period, b.b_size, b.b_root, b.b_done, o.o_id, o.o_attempt, o.o_from,
           o.o_tx, o.o_nonce, o.o_height, o.o_recorded, o.o_sent, o.o_state
      FROM b LEFT JOIN o ON true
     ORDER BY o.o_attempt;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION anchor_job_input(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION anchor_job_input(uuid, uuid) TO levyrail_worker;
