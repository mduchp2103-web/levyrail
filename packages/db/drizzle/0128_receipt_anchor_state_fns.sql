-- ADR-023 §5.3, §6 (PR 3b-ii(b) of §10 item 3): record_anchor_state, the worker's changes of an
-- anchor's state. Only levyrail_worker calls it, with a live claim of an anchor_send or
-- anchor_check job; the batch and the chain come from that job, never from a parameter. Each call
-- writes one event, at most one attempt update, and its jobs, in one transaction (rule 3). The
-- transitions are the table of ADR-023 §6.1 (agreed in review); anything else is check_violation.
--
-- Shape (where §6 leaves it to C1):
-- * The claim is checked first (anchor_job_claim, 0123: 55P03 when gone), before any advisory lock
--   or write, so a worker whose job was reclaimed records nothing.
-- * Locks: on Base the anchor address (the attempt's, or the one passed for a send job's
--   nonce_consumed), then the batch; on Solana the batch only. The order of record_anchor_attempt
--   (0125), so an attempt and a state of one address or batch never interleave. seq is the batch's
--   last + 1 under the batch lock.
-- * An outcome is about the claimed job's (batch, chain). Once that (batch, chain) has an
--   anchored event, every state is refused.
-- * A check job's outcome names a non-final attempt (0125). expired, a nonce_consumed failed and
--   unknown name the latest non-final attempt; anchored and a reverted failed may name any
--   non-final one, because after a person's replacement (§5.3 item 4) either transaction on the
--   nonce may be the one that is included. Once one is, 0125 makes the other final (its nonce is
--   used), so a new send follows only then.
-- * A send job records pending or a nonce_consumed failed only while its (batch, chain) has no
--   non-final attempt: a send job reclaimed after recording an attempt records sent (p_sent
--   false), so the check job reads the chain (rule 5).
-- * anchored stores the two reads (§6, rule 6): evidence.block (an integer, the block number or the
--   slot), evidence.block_time and evidence.read_at (UTC timestamps), evidence.sources (two
--   distinct labels), and on Base evidence.block_hash (0x and 64 hex digits; absent on Solana).
-- * A new send is queued only when the old attempt can never land (rule 5), proved by stored reads:
--   - expired (Solana): evidence.finalized_block_height, an integer read with getBlockHeight,
--     above the attempt's last_valid_block_height, and evidence.signature_found false
--     (getSignatureStatuses with searchTransactionHistory found nothing);
--   - failed with no reason (Base, reverted): the same reads as anchored, and
--     evidence.receipt_status 0, the included transaction's status read from both sources, and
--     fee_paid.
--   With anchored and a reverted failed, evidence.tx_id is the named attempt's tx_id: the reads
--   are of that transaction, never of another one on the same nonce.
--   So the events' evidence check (0121) widens: evidence is stored with anchored, expired and a
--   failed that has no reason, and only with those.
-- * fee_paid is an integer of at least 1 in the chain's smallest unit (wei, lamports): no included
--   transaction is free, so 0 would be an unknown fee written as known (rule 7). It is written once on the
--   attempt by the set-once guard (0121) with anchored or a reverted failed. Other states never
--   write it: an attempt without fee_paid has an unknown fee, never 0 (rule 7).
-- * sent: the send job's latest attempt, with no event about it yet. p_sent true marks sent_at (the
--   guard sets it to the time of the update). p_sent false is a send job reclaimed after a crash:
--   whether the transaction went out is unknown, so it is never sent again (rule 5) and sent_at
--   stays null; the check job reads the chain from there.
-- * unknown (Base) needs the attempt recorded 24 hours or more ago (§5.3 item 4: the clock is
--   recorded_at). The check keeps reading: it is deferred by 1 hour, and a landing later is still
--   recorded as anchored.
-- * Delays are the database clock. A job that would be put back while one of the same queue key is
--   already queued ends as done (defer_anchor_job, 0123). A new job is not queued if one of its key
--   and kind is queued already; a queued job of the key of the other kind becomes the needed one
--   (one queued per key, 0121), so the next step is never dropped.
ALTER TABLE "receipt_anchor_events" DROP CONSTRAINT "receipt_anchor_events_evidence";--> statement-breakpoint
ALTER TABLE "receipt_anchor_events" ADD CONSTRAINT "receipt_anchor_events_evidence" CHECK (("receipt_anchor_events"."evidence" IS NOT NULL) = ("receipt_anchor_events"."state" IN ('anchored', 'expired') OR ("receipt_anchor_events"."state" = 'failed' AND "receipt_anchor_events"."reason" IS NULL)) AND ("receipt_anchor_events"."evidence" IS NULL OR jsonb_typeof("receipt_anchor_events"."evidence") = 'object'));
--> statement-breakpoint
CREATE FUNCTION record_anchor_state(p_job uuid, p_claim uuid, p_state text, p_reason text,
  p_attempt uuid, p_from_address text, p_sent boolean, p_evidence jsonb, p_fee_paid bigint)
  RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.receipt_anchor_jobs%ROWTYPE;
  a public.receipt_anchor_attempts%ROWTYPE;
  base boolean;
  address text;
  needs_attempt boolean;
  fee boolean := false;
  height text;
  next_seq integer;
BEGIN
  -- 1. The claim, before any lock or write.
  j := public.anchor_job_claim(p_job, p_claim);
  base := j.chain LIKE 'eip155:%';
  -- 2. The transition: the job's kind, the state and the reason (ADR-023 §6.1).
  IF NOT (CASE j.kind
       WHEN 'anchor_send' THEN
         (p_state = 'sent' AND p_reason IS NULL)
         OR (p_state = 'pending' AND p_reason IN ('insufficient_funds', 'fee_cap'))
         OR (p_state = 'failed' AND p_reason = 'nonce_consumed' AND base)
       WHEN 'anchor_check' THEN
         (p_state = 'anchored' AND p_reason IS NULL)
         OR (p_state = 'expired' AND p_reason IS NULL AND NOT base)
         OR (p_state = 'failed' AND (p_reason IS NULL OR p_reason = 'nonce_consumed') AND base)
         OR (p_state = 'unknown' AND (p_reason IS NULL OR p_reason IN ('not_found', 'sources_disagree'))
             AND base)
       ELSE false END IS TRUE) THEN
    RAISE EXCEPTION 'record_anchor_state: % (%) is not a state an % job records on %',
      p_state, coalesce(p_reason, 'no reason'), j.kind, j.chain USING ERRCODE = 'check_violation';
  END IF;
  needs_attempt := j.kind = 'anchor_check' OR p_state = 'sent';
  IF needs_attempt <> (p_attempt IS NOT NULL) THEN
    RAISE EXCEPTION 'record_anchor_state: % names an attempt exactly when it is about one', p_state
      USING ERRCODE = 'check_violation';
  END IF;
  IF (p_state = 'sent') <> (p_sent IS NOT NULL) THEN
    RAISE EXCEPTION 'record_anchor_state: sent, and only sent, says whether it went out'
      USING ERRCODE = 'check_violation';
  END IF;
  fee := p_state = 'anchored' OR (p_state = 'failed' AND p_reason IS NULL);
  IF fee <> (p_fee_paid IS NOT NULL) OR p_fee_paid < 1 THEN
    RAISE EXCEPTION 'record_anchor_state: fee_paid, an integer of at least 1, comes with anchored and a reverted failed only'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (p_state IN ('anchored', 'expired') OR (p_state = 'failed' AND p_reason IS NULL))
     <> (p_evidence IS NOT NULL) OR pg_catalog.jsonb_typeof(p_evidence) <> 'object' THEN
    RAISE EXCEPTION 'record_anchor_state: evidence, an object, comes with anchored, expired and a reverted failed only'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_from_address IS NOT NULL AND (j.kind <> 'anchor_send' OR p_reason IS DISTINCT FROM 'nonce_consumed') THEN
    RAISE EXCEPTION 'record_anchor_state: from_address is passed only with a send job''s nonce_consumed'
      USING ERRCODE = 'check_violation';
  END IF;
  -- 3. The attempt and the address.
  IF p_attempt IS NOT NULL THEN
    SELECT * INTO a FROM public.receipt_anchor_attempts x WHERE x.id = p_attempt;
    IF NOT FOUND OR a.batch_id <> j.batch_id OR a.chain <> j.chain THEN
      RAISE EXCEPTION 'record_anchor_state: the attempt is not one of the job''s batch and chain'
        USING ERRCODE = 'check_violation';
    END IF;
    address := a.from_address;
  ELSIF p_reason = 'nonce_consumed' THEN
    IF p_from_address IS NULL THEN
      RAISE EXCEPTION 'record_anchor_state: nonce_consumed names the address' USING ERRCODE = 'check_violation';
    END IF;
    address := p_from_address;
  END IF;
  -- 4. Locks: the address (Base), then the batch, as record_anchor_attempt (0125).
  IF base AND address IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('receipt_anchor_address:' || j.chain || ':' || address, 0));
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('receipt_anchor_batch:' || j.batch_id::text, 0));
  -- 5. Checks under the locks.
  IF EXISTS (SELECT 1 FROM public.receipt_anchor_events e
              WHERE e.batch_id = j.batch_id AND e.chain = j.chain AND e.state = 'anchored') THEN
    RAISE EXCEPTION 'record_anchor_state: the batch is anchored on %; nothing follows', j.chain
      USING ERRCODE = 'check_violation';
  END IF;
  IF j.kind = 'anchor_send' AND p_state <> 'sent' AND EXISTS (
       SELECT 1 FROM public.receipt_anchor_attempts x
        WHERE x.batch_id = j.batch_id AND x.chain = j.chain AND NOT public.anchor_attempt_final(x.id)) THEN
    RAISE EXCEPTION 'record_anchor_state: the (batch, chain) has a live attempt: a send job records sent'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_state = 'sent' THEN
    IF EXISTS (SELECT 1 FROM public.receipt_anchor_attempts x
                WHERE x.batch_id = j.batch_id AND x.chain = j.chain AND x.attempt > a.attempt)
       OR EXISTS (SELECT 1 FROM public.receipt_anchor_events e WHERE e.attempt_id = a.id) THEN
      RAISE EXCEPTION 'record_anchor_state: sent is about the latest attempt, before any event about it'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF p_attempt IS NOT NULL THEN
    IF public.anchor_attempt_final(a.id)
       OR (p_state <> 'anchored' AND NOT (p_state = 'failed' AND p_reason IS NULL) AND EXISTS (
             SELECT 1 FROM public.receipt_anchor_attempts x
              WHERE x.batch_id = j.batch_id AND x.chain = j.chain AND x.attempt > a.attempt
                AND NOT public.anchor_attempt_final(x.id))) THEN
      RAISE EXCEPTION 'record_anchor_state: % is about a non-final attempt (the latest, unless anchored or reverted)', p_state
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF p_state = 'anchored' OR (p_state = 'failed' AND p_reason IS NULL) THEN
    -- One check of the reads for both outcomes that name an included transaction (C4 B1 on
    -- #1537): a reverted failed queues a new send, so it needs the same two reads as anchored.
    -- A missing key makes a regex test null: the whole test must be false to pass.
    IF (pg_catalog.jsonb_typeof(p_evidence -> 'block') IS DISTINCT FROM 'number'
       OR (p_evidence ->> 'block') !~ '^[0-9]{1,18}$'
       OR (p_evidence ->> 'block_time') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?Z$'
       OR (p_evidence ->> 'read_at') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?Z$'
       OR pg_catalog.jsonb_typeof(p_evidence -> 'sources') IS DISTINCT FROM 'array'
       OR pg_catalog.jsonb_array_length(CASE WHEN pg_catalog.jsonb_typeof(p_evidence -> 'sources') = 'array'
                                             THEN p_evidence -> 'sources' ELSE '[]'::jsonb END) <> 2
       OR (p_evidence -> 'sources' -> 0) = (p_evidence -> 'sources' -> 1)
       OR (p_evidence -> 'sources' ->> 0) !~ '^[a-z0-9_-]{1,40}$'
       OR (p_evidence -> 'sources' ->> 1) !~ '^[a-z0-9_-]{1,40}$'
       OR pg_catalog.jsonb_typeof(p_evidence -> 'sources' -> 0) IS DISTINCT FROM 'string'
       OR pg_catalog.jsonb_typeof(p_evidence -> 'sources' -> 1) IS DISTINCT FROM 'string'
       OR (CASE WHEN base THEN (p_evidence ->> 'block_hash') !~ '^0x[0-9a-f]{64}$'
                     OR pg_catalog.jsonb_typeof(p_evidence -> 'block_hash') IS DISTINCT FROM 'string'
                ELSE p_evidence ? 'block_hash' END)) IS NOT FALSE THEN
      RAISE EXCEPTION 'record_anchor_state: % needs the reads: block, block_time, read_at, two sources, and the block hash on Base only', p_state
        USING ERRCODE = 'check_violation';
    END IF;
    -- The reads are of the named attempt's own transaction (C4 S1 on #1537): after a person's
    -- replacement two transactions share a nonce, and the outcome and its fee belong to one.
    IF pg_catalog.jsonb_typeof(p_evidence -> 'tx_id') IS DISTINCT FROM 'string'
       OR (p_evidence ->> 'tx_id') IS DISTINCT FROM a.tx_id THEN
      RAISE EXCEPTION 'record_anchor_state: the reads are of another transaction than the attempt''s'
        USING ERRCODE = 'check_violation';
    END IF;
    -- A reverted failed: the included transaction's status 0, as both sources read it (a
    -- disagreement is unknown / sources_disagree, never failed).
    IF p_state = 'failed' AND (p_evidence -> 'receipt_status') IS DISTINCT FROM '0'::jsonb THEN
      RAISE EXCEPTION 'record_anchor_state: a reverted failed needs the included transaction''s status 0'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF p_state = 'expired' THEN
    height := p_evidence ->> 'finalized_block_height';
    IF pg_catalog.jsonb_typeof(p_evidence -> 'finalized_block_height') <> 'number'
       OR (CASE WHEN height ~ '^[0-9]{1,18}$' THEN height::bigint <= a.last_valid_block_height
                ELSE true END)
       OR (p_evidence -> 'signature_found') IS DISTINCT FROM 'false'::jsonb THEN
      RAISE EXCEPTION 'record_anchor_state: expired needs a finalized block height above the attempt''s last valid one and its signature not found'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF p_state = 'unknown' AND a.recorded_at > pg_catalog.clock_timestamp() - interval '24 hours' THEN
    RAISE EXCEPTION 'record_anchor_state: unknown comes 24 hours after the attempt was recorded'
      USING ERRCODE = 'check_violation';
  END IF;
  -- 6. The event, the attempt, the jobs.
  SELECT coalesce(max(e.seq), 0) + 1 INTO next_seq FROM public.receipt_anchor_events e
   WHERE e.batch_id = j.batch_id;
  INSERT INTO public.receipt_anchor_events (id, batch_id, chain, seq, state, reason, from_address,
    attempt_id, evidence, made_by)
  VALUES (pg_catalog.gen_random_uuid(), j.batch_id, j.chain, next_seq, p_state, p_reason,
    CASE WHEN p_reason = 'nonce_consumed' THEN address END, p_attempt, p_evidence, 'worker');
  IF p_sent THEN
    UPDATE public.receipt_anchor_attempts SET sent_at = pg_catalog.statement_timestamp()
     WHERE id = a.id;
  ELSIF fee THEN
    UPDATE public.receipt_anchor_attempts SET fee_paid = p_fee_paid WHERE id = a.id;
  END IF;
  IF p_state IN ('pending', 'failed') AND j.kind = 'anchor_send' THEN
    PERFORM public.defer_anchor_job(p_job, p_claim, pg_catalog.clock_timestamp()
      + CASE WHEN p_state = 'pending' THEN interval '6 hours' ELSE interval '1 hour' END);
  ELSIF p_state = 'unknown' THEN
    PERFORM public.defer_anchor_job(p_job, p_claim, pg_catalog.clock_timestamp() + interval '1 hour');
  ELSE
    PERFORM public.finish_anchor_job(p_job, p_claim);
    IF p_state = 'sent' OR p_state = 'expired' OR (p_state = 'failed' AND p_reason IS NULL) THEN
      UPDATE public.receipt_anchor_jobs q
         SET kind = CASE WHEN p_state = 'sent' THEN 'anchor_check' ELSE 'anchor_send' END,
             run_after = pg_catalog.clock_timestamp()
               + CASE WHEN p_state = 'sent' THEN interval '1 minute' ELSE interval '0' END
       WHERE q.status = 'queued' AND q.batch_id = j.batch_id AND q.chain = j.chain
         AND q.kind = CASE WHEN p_state = 'sent' THEN 'anchor_send' ELSE 'anchor_check' END;
      INSERT INTO public.receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after)
      SELECT pg_catalog.gen_random_uuid(),
             CASE WHEN p_state = 'sent' THEN 'anchor_check' ELSE 'anchor_send' END,
             j.batch_id, j.chain, 'queued',
             pg_catalog.clock_timestamp() + CASE WHEN p_state = 'sent' THEN interval '1 minute' ELSE interval '0' END
       WHERE NOT EXISTS (SELECT 1 FROM public.receipt_anchor_jobs q
                          WHERE q.status = 'queued' AND q.kind <> 'anchor_build'
                            AND q.batch_id = j.batch_id AND q.chain = j.chain);
    END IF;
  END IF;
  RETURN next_seq;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION record_anchor_state(uuid, uuid, text, text, uuid, text, boolean, jsonb, bigint) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION record_anchor_state(uuid, uuid, text, text, uuid, text, boolean, jsonb, bigint) TO levyrail_worker;
