-- ADR-023 §5.3 items 1 and 7, §6 (PR 3b-ii(a) of §10 item 3): the Base nonce and the record of an
-- attempt before it is sent (rule 5). Only levyrail_worker calls the two public functions, with a
-- live claim of an anchor_send job; the batch and the chain always come from that job, never from a
-- parameter. The state functions (sent, deferred, outcomes) come in PR 3b-ii(b).
--
-- Shape (where §6 leaves it to C1):
-- * Refusals the worker must tell apart have their own SQLSTATE, class LRA:
--   LRA01 anchor_attempt_live     a (batch, chain) already has an attempt that is not final, or is
--                                 anchored (§5.3 item 7, first bullet);
--   LRA02 anchor_address_busy     Base: an earlier attempt from the address, on any batch, is not
--                                 final (§5.3 item 7, second bullet);
--   LRA03 anchor_key_alert        Base: a nonce_consumed failure of the address has not been
--                                 cleared by a person (key_alert_cleared recorded after it);
--   LRA04 anchor_key_nonce_ahead  Base: the nonce read at finalized is above the next one Levyrail
--                                 would use: something else used the key. Nothing is inserted; the
--                                 worker records nonce_consumed in its own transaction (PR 3b-ii(b));
--   LRA05 anchor_nonce_stale      Base: the nonce passed is not the next one (a concurrent insert,
--                                 or a stale read); the worker reads it again. Checked before LRA04,
--                                 so a stale nonce never raises a false key alert.
--   Bad input is check_violation; a claim that is not live is 55P03 (anchor_job_claim, 0123).
-- * An attempt is final once
--   - an event about it is anchored, expired or failed (a person's key_alert_cleared is an
--     acknowledgement, never an outcome, whatever it names); or
--   - its (batch, chain) is anchored by any attempt; or
--   - on Base, another attempt on its nonce (chain, address, nonce) is anchored or failed: the
--     nonce was used, so this one can never land (a person's replacement, §5.3 item 4).
-- * A key alert does not move the nonce. A nonce read at finalized above the next one means the key
--   was used outside Levyrail: the database never skips the gap. A person's clear acknowledges the
--   alert (LRA03 lifts); the address sends again only if the chain's finalized nonce is back at the
--   next one (a false alarm). Otherwise LRA04 stays, and recovery is a new key and address (§5.4,
--   key rotation), whose first nonce is the one read at finalized.
-- * The order of a nonce_consumed and its clear is their recorded_at (statement time). PR 3b-ii(b)
--   and the ops function write both under this address's lock, and a clear is refused while the
--   alert it clears is not the address's latest.
-- * The next Base nonce is one above the highest nonce Levyrail recorded for the (chain, address),
--   a person's replacement included (it reuses a nonce, so it never raises the highest); with none
--   recorded, the nonce the worker read at finalized.
-- * record_anchor_attempt takes two advisory locks, the anchor address and then the batch, in that
--   order; every later writer that takes both takes them in this order. The batch lock is the one
--   record_anchor_state takes for seq (0121's note), so an attempt and a state change of the same
--   batch never interleave.
-- * made_by is 'worker', set here and never a parameter (C4's review of 0121, nit 2), so the
--   worker-nonce index of 0121 always covers the worker's attempts.
-- * Why a claimed send and a queued check of one (batch, chain) may coexist (the queue's index
--   covers queued jobs only; C4's review of 0121, nit 3): the check job only reads the chain and
--   records outcomes; only record_anchor_attempt makes something to send, and it refuses a second
--   live attempt under the address and batch locks, whatever jobs exist.
CREATE FUNCTION anchor_send_claim(p_job uuid, p_claim uuid) RETURNS receipt_anchor_jobs
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.receipt_anchor_jobs%ROWTYPE;
BEGIN
  j := public.anchor_job_claim(p_job, p_claim);
  IF j.kind <> 'anchor_send' THEN
    RAISE EXCEPTION 'anchor job %: only an anchor_send job records an attempt', p_job
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN j;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION anchor_send_claim(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION anchor_attempt_final(p_attempt uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  -- Events are read by (batch, chain) first, the index of 0121, never by attempt alone.
  SELECT EXISTS (SELECT 1 FROM public.receipt_anchor_attempts a
                   JOIN public.receipt_anchor_events e ON e.batch_id = a.batch_id AND e.chain = a.chain
                  WHERE a.id = p_attempt
                    AND (e.state = 'anchored'
                         OR (e.attempt_id = a.id
                             AND (e.state = 'failed'
                                  -- Only a Solana blockhash expires (§5.3 item 4); a Base
                                  -- transaction can land while its nonce is unused.
                                  OR (e.state = 'expired' AND a.chain NOT LIKE 'eip155:%'))
                             AND e.reason IS DISTINCT FROM 'key_alert_cleared')))
      OR EXISTS (SELECT 1 FROM public.receipt_anchor_attempts a
                   JOIN public.receipt_anchor_attempts o
                     ON o.chain = a.chain AND o.from_address = a.from_address AND o.nonce = a.nonce
                    AND o.id <> a.id
                   JOIN public.receipt_anchor_events e
                     ON e.batch_id = o.batch_id AND e.chain = o.chain AND e.attempt_id = o.id
                  WHERE a.id = p_attempt AND a.nonce IS NOT NULL
                    AND e.state IN ('anchored', 'failed')
                    AND e.reason IS DISTINCT FROM 'key_alert_cleared')
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION anchor_attempt_final(uuid) FROM PUBLIC;
--> statement-breakpoint
-- Open while a nonce_consumed of the (chain, address) has no key_alert_cleared recorded after it.
-- A clear with the same recorded_at does not count: the alert stays open.
CREATE FUNCTION anchor_key_alert_open(p_chain text, p_address text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.receipt_anchor_events c
     WHERE c.reason = 'nonce_consumed' AND c.chain = p_chain AND c.from_address = p_address
       AND NOT EXISTS (SELECT 1 FROM public.receipt_anchor_events k
                        WHERE k.reason = 'key_alert_cleared' AND k.chain = p_chain
                          AND k.from_address = p_address AND k.recorded_at > c.recorded_at))
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION anchor_key_alert_open(text, text) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION anchor_nonce_after(p_chain text, p_address text) RETURNS bigint
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT max(a.nonce) + 1 FROM public.receipt_anchor_attempts a
   WHERE a.chain = p_chain AND a.from_address = p_address
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION anchor_nonce_after(text, text) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION anchor_next_nonce(p_job uuid, p_claim uuid, p_address text, p_finalized_nonce bigint)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.receipt_anchor_jobs%ROWTYPE;
BEGIN
  j := public.anchor_send_claim(p_job, p_claim);
  IF j.chain NOT LIKE 'eip155:%' OR p_address IS NULL OR p_address !~ '^0x[0-9a-f]{40}$'
     OR p_finalized_nonce IS NULL OR p_finalized_nonce < 0 THEN
    RAISE EXCEPTION 'anchor_next_nonce: a Base job, a lower-case address and a nonce read at finalized (0 or more)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN coalesce(public.anchor_nonce_after(j.chain, p_address), p_finalized_nonce);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION anchor_next_nonce(uuid, uuid, text, bigint) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION anchor_next_nonce(uuid, uuid, text, bigint) TO levyrail_worker;
--> statement-breakpoint
CREATE FUNCTION record_anchor_attempt(p_job uuid, p_claim uuid, p_from_address text, p_raw_tx bytea,
  p_tx_id text, p_nonce bigint, p_finalized_nonce bigint, p_recent_blockhash text,
  p_last_valid_block_height bigint) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.receipt_anchor_jobs%ROWTYPE;
  next_nonce bigint;
  n integer;
  new_id uuid := pg_catalog.gen_random_uuid();
BEGIN
  j := public.anchor_send_claim(p_job, p_claim);
  IF p_from_address IS NULL THEN
    RAISE EXCEPTION 'record_anchor_attempt: from_address is required' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('receipt_anchor_address:' || j.chain || ':' || p_from_address, 0));
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('receipt_anchor_batch:' || j.batch_id::text, 0));
  IF EXISTS (SELECT 1 FROM public.receipt_anchor_events e
              WHERE e.batch_id = j.batch_id AND e.chain = j.chain AND e.state = 'anchored')
     OR EXISTS (SELECT 1 FROM public.receipt_anchor_attempts a
                 WHERE a.batch_id = j.batch_id AND a.chain = j.chain
                   AND NOT public.anchor_attempt_final(a.id)) THEN
    RAISE EXCEPTION 'anchor_attempt_live' USING ERRCODE = 'LRA01';
  END IF;
  IF j.chain LIKE 'eip155:%' THEN
    IF p_nonce IS NULL OR p_nonce < 0 OR p_finalized_nonce IS NULL OR p_finalized_nonce < 0 THEN
      RAISE EXCEPTION 'record_anchor_attempt: a Base attempt has a nonce and the nonce read at finalized'
        USING ERRCODE = 'check_violation';
    END IF;
    IF public.anchor_key_alert_open(j.chain, p_from_address) THEN
      RAISE EXCEPTION 'anchor_key_alert' USING ERRCODE = 'LRA03';
    END IF;
    IF EXISTS (SELECT 1 FROM public.receipt_anchor_attempts a
                WHERE a.chain = j.chain AND a.from_address = p_from_address
                  AND NOT public.anchor_attempt_final(a.id)) THEN
      RAISE EXCEPTION 'anchor_address_busy' USING ERRCODE = 'LRA02';
    END IF;
    next_nonce := coalesce(public.anchor_nonce_after(j.chain, p_from_address), p_finalized_nonce);
    IF p_nonce <> next_nonce THEN
      RAISE EXCEPTION 'anchor_nonce_stale' USING ERRCODE = 'LRA05';
    END IF;
    IF p_finalized_nonce > next_nonce THEN
      RAISE EXCEPTION 'anchor_key_nonce_ahead' USING ERRCODE = 'LRA04';
    END IF;
  ELSIF p_nonce IS NOT NULL OR p_finalized_nonce IS NOT NULL THEN
    RAISE EXCEPTION 'record_anchor_attempt: a Solana attempt has no nonce' USING ERRCODE = 'check_violation';
  END IF;
  SELECT coalesce(max(a.attempt), 0) + 1 INTO n FROM public.receipt_anchor_attempts a
   WHERE a.batch_id = j.batch_id AND a.chain = j.chain;
  INSERT INTO public.receipt_anchor_attempts (id, batch_id, chain, attempt, from_address, raw_tx,
    tx_id, nonce, recent_blockhash, last_valid_block_height, made_by)
  VALUES (new_id, j.batch_id, j.chain, n, p_from_address, p_raw_tx, p_tx_id, p_nonce,
    p_recent_blockhash, p_last_valid_block_height, 'worker');
  RETURN new_id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION record_anchor_attempt(uuid, uuid, text, bytea, text, bigint, bigint, text, bigint) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION record_anchor_attempt(uuid, uuid, text, bytea, text, bigint, bigint, text, bigint) TO levyrail_worker;
