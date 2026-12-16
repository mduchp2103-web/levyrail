-- ADR-023 §5.3 items 4 and 7, §6 (PR 3b-ii(c) of §10 item 3): record_anchor_manual, a person's
-- steps on an anchor, run by the ops script as the tables' owner. No runtime role may execute it,
-- the worker included: these are a person's decisions, never the worker's (§5.3 item 4). The
-- actions are the table of ADR-023 §6.1, agreed in review:
-- * clear_key_alert (Base): a person clears the key alert of an address. Refused when no alert
--   of that (chain, address) is open, so a second clear of the same alert is refused. The batch
--   and chain are those of the alert's latest nonce_consumed event. A send of that batch is
--   queued now unless a send or check of that (batch, chain) is queued or claimed already.
-- * rebroadcast (both chains): the same recorded raw bytes went out again. It names the latest
--   non-final attempt of the (batch, chain) and passes no bytes, so it can never become a new
--   transaction (rule 5). Marks sent_at if still null; queues a check in 1 minute unless one is
--   queued or claimed.
-- * replace (Base): a person's replacement on the same nonce with a higher fee, recorded before it
--   is sent. The from_address and nonce are the stored attempt's, never inputs; the tx_id must be
--   unused (its unique key). The database cannot check that tx_id is the hash of raw_tx (no
--   keccak in PostgreSQL): the ops script checks it before calling, and the check job records
--   anchored only from the chain reads of a recorded tx_id (record_anchor_state, 0126).
-- * replacement_sent (Base): the replacement went out. It names a person's attempt with no event
--   yet; marks sent_at; queues a check in 1 minute unless one is queued or claimed.
-- Every action is refused once the (batch, chain) is anchored. The person's name is made_by:
-- a note of at most 200 characters (kill_switch_note_ok), never "worker" in any case or spacing,
-- so the worker-nonce index of 0121 never covers a person's attempt. Locks: on Base the address,
-- then the batch (0124's order); on Solana the batch. The event (seq the batch's last + 1), the
-- attempt and the jobs commit together (rule 3). Bad input and a refused step are
-- check_violation; a reused tx_id is 0121's unique_violation.
CREATE FUNCTION record_anchor_manual(p_batch uuid, p_chain text, p_action text, p_person text,
  p_attempt uuid, p_from_address text, p_raw_tx bytea, p_tx_id text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a public.receipt_anchor_attempts%ROWTYPE;
  base boolean := p_chain LIKE 'eip155:%';
  address text;
  next_seq integer;
  new_id uuid := pg_catalog.gen_random_uuid();
  refuse text;
BEGIN
  IF p_batch IS NULL OR p_chain IS NULL OR p_person IS NULL
     OR NOT public.kill_switch_note_ok(p_person, 200)
     OR pg_catalog.lower(pg_catalog.regexp_replace(p_person, '\s', '', 'g')) = 'worker'
     OR p_action IS NULL OR p_action NOT IN ('clear_key_alert', 'rebroadcast', 'replace', 'replacement_sent')
     OR (p_action <> 'rebroadcast' AND NOT base)
     OR (p_action = 'clear_key_alert') <> (p_from_address IS NOT NULL)
     OR (p_action = 'clear_key_alert') = (p_attempt IS NOT NULL)
     OR (p_action = 'replace') <> (p_raw_tx IS NOT NULL AND p_tx_id IS NOT NULL)
     OR (p_action <> 'replace' AND (p_raw_tx IS NOT NULL OR p_tx_id IS NOT NULL)) THEN
    RAISE EXCEPTION 'record_anchor_manual: % is not an action with these inputs', coalesce(p_action, 'no action')
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_attempt IS NOT NULL THEN
    SELECT * INTO a FROM public.receipt_anchor_attempts x WHERE x.id = p_attempt;
    IF NOT FOUND OR a.batch_id <> p_batch OR a.chain <> p_chain THEN
      RAISE EXCEPTION 'record_anchor_manual: the attempt is not one of the batch and chain'
        USING ERRCODE = 'check_violation';
    END IF;
    address := a.from_address;
  ELSE
    address := p_from_address;
  END IF;
  IF base THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('receipt_anchor_address:' || p_chain || ':' || address, 0));
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('receipt_anchor_batch:' || p_batch::text, 0));
  IF EXISTS (SELECT 1 FROM public.receipt_anchor_events e
              WHERE e.batch_id = p_batch AND e.chain = p_chain AND e.state = 'anchored') THEN
    RAISE EXCEPTION 'record_anchor_manual: the batch is anchored on %; nothing follows', p_chain
      USING ERRCODE = 'check_violation';
  END IF;
  refuse := CASE p_action
    WHEN 'clear_key_alert' THEN
      CASE WHEN NOT public.anchor_key_alert_open(p_chain, address) THEN 'no key alert is open'
           WHEN (SELECT e.batch_id FROM public.receipt_anchor_events e
                  WHERE e.reason = 'nonce_consumed' AND e.chain = p_chain AND e.from_address = address
                  ORDER BY e.recorded_at DESC, e.seq DESC LIMIT 1) IS DISTINCT FROM p_batch
             THEN 'the batch is not the alert''s' END
    WHEN 'replacement_sent' THEN
      CASE WHEN a.made_by = 'worker' THEN 'the attempt is not a person''s replacement'
           WHEN public.anchor_attempt_final(a.id) THEN 'the attempt is final'
           WHEN EXISTS (SELECT 1 FROM public.receipt_anchor_events e WHERE e.attempt_id = a.id)
             THEN 'the replacement has an event already' END
    WHEN 'rebroadcast' THEN
      CASE WHEN public.anchor_attempt_final(a.id) THEN 'the attempt is final'
           WHEN EXISTS (SELECT 1 FROM public.receipt_anchor_attempts x
                         WHERE x.batch_id = p_batch AND x.chain = p_chain AND x.attempt > a.attempt
                           AND NOT public.anchor_attempt_final(x.id))
             THEN 'the attempt is not the latest live one' END
    ELSE -- replace
      CASE WHEN public.anchor_attempt_final(a.id) THEN 'the attempt is final' END
  END;
  IF refuse IS NOT NULL THEN
    RAISE EXCEPTION 'record_anchor_manual: %', refuse USING ERRCODE = 'check_violation';
  END IF;
  IF p_action = 'replace' THEN
    INSERT INTO public.receipt_anchor_attempts (id, batch_id, chain, attempt, from_address, raw_tx,
      tx_id, nonce, made_by)
    SELECT new_id, p_batch, p_chain, max(x.attempt) + 1, a.from_address, p_raw_tx, p_tx_id, a.nonce,
           p_person
      FROM public.receipt_anchor_attempts x WHERE x.batch_id = p_batch AND x.chain = p_chain;
    RETURN new_id;
  END IF;
  SELECT coalesce(max(e.seq), 0) + 1 INTO next_seq FROM public.receipt_anchor_events e
   WHERE e.batch_id = p_batch;
  INSERT INTO public.receipt_anchor_events (id, batch_id, chain, seq, state, reason, from_address,
    attempt_id, made_by)
  VALUES (new_id, p_batch, p_chain, next_seq,
    CASE WHEN p_action = 'clear_key_alert' THEN 'failed' ELSE 'sent' END,
    CASE p_action WHEN 'clear_key_alert' THEN 'key_alert_cleared'
                  WHEN 'rebroadcast' THEN 'manual_rebroadcast' ELSE 'manual_replacement' END,
    CASE WHEN p_action = 'clear_key_alert' THEN address END, p_attempt, p_person);
  IF p_attempt IS NOT NULL THEN
    UPDATE public.receipt_anchor_attempts SET sent_at = pg_catalog.statement_timestamp()
     WHERE id = a.id AND sent_at IS NULL;
  END IF;
  INSERT INTO public.receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after)
  SELECT pg_catalog.gen_random_uuid(),
         CASE WHEN p_action = 'clear_key_alert' THEN 'anchor_send' ELSE 'anchor_check' END,
         p_batch, p_chain, 'queued',
         pg_catalog.clock_timestamp()
           + CASE WHEN p_action = 'clear_key_alert' THEN interval '0' ELSE interval '1 minute' END
   WHERE NOT EXISTS (SELECT 1 FROM public.receipt_anchor_jobs q
                      WHERE q.status IN ('queued', 'claimed') AND q.kind <> 'anchor_build'
                        AND q.batch_id = p_batch AND q.chain = p_chain);
  RETURN new_id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION record_anchor_manual(uuid, text, text, text, uuid, text, bytea, text) FROM PUBLIC;
