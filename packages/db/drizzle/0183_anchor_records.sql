-- What a reader is told of a day's batch (ADR-023 §4.1, ADR-035 §3.4), for the anchors[] of a receipt, a
-- verification and a confirmation, and for an evidence pack's anchors/. The API reads its org's leaves and
-- the batches itself; the states of the chains and of the timestamp are in tables that no runtime role reads
-- (ADR-023 §6), so an owner function answers them. It holds no tenant data: what it returns is the same for
-- every org, and is public once the batch is on chain.
-- * chains: per chain its latest event. Anchored is final (nothing is recorded after it, 0129), and only
--   then are the transaction, the block and its time given; every other state is pending or unknown.
--   A batch with no chain yet gives no row: an entry names at least one.
-- * stamp: null while the batch has neither a timestamp job nor an attempt: the authority is off, and the
--   entry then has no timestamp key at all.
CREATE FUNCTION anchor_records(p_batches uuid[])
RETURNS TABLE (batch_id uuid, period text, tree_size integer, root bytea, chains jsonb, stamp jsonb, token bytea)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT b.id, b.period::text, b.tree_size, b.root, ch.chains,
         CASE WHEN s.id IS NOT NULL THEN
                pg_catalog.jsonb_build_object('status', 'stamped', 'gen_time', pg_catalog.date_trunc('milliseconds', s.gen_time), 'tsa', s.tsa,
                  'token_sha256', pg_catalog.encode(s.token_sha256, 'hex'))
              WHEN last.state IS NOT NULL
                OR EXISTS (SELECT 1 FROM public.receipt_anchor_timestamps t WHERE t.batch_id = b.id)
                OR EXISTS (SELECT 1 FROM public.receipt_anchor_jobs j
                            WHERE j.batch_id = b.id AND j.kind = 'anchor_timestamp') THEN
                pg_catalog.jsonb_build_object('status', CASE last.state WHEN 'failed' THEN 'failed' ELSE 'pending' END,
                  'gen_time', NULL, 'tsa', NULL, 'token_sha256', NULL)
         END,
         s.token
    FROM public.receipt_anchor_batches b
    CROSS JOIN LATERAL (
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('chain', e.chain,
               'status', CASE WHEN e.state IN ('anchored', 'unknown') THEN e.state ELSE 'pending' END,
               'tx', CASE WHEN e.state = 'anchored' THEN a.tx_id END,
               'block', CASE WHEN e.state = 'anchored' THEN e.evidence ->> 'block' END,
               'block_time', CASE WHEN e.state = 'anchored' THEN e.evidence ->> 'block_time' END)
             ORDER BY e.chain COLLATE "C") AS chains
        FROM (SELECT DISTINCT ON (x.chain) x.chain, x.state, x.attempt_id, x.evidence
                FROM public.receipt_anchor_events x
               WHERE x.batch_id = b.id AND x.chain IS NOT NULL ORDER BY x.chain, x.seq DESC) e
        LEFT JOIN public.receipt_anchor_attempts a ON a.id = e.attempt_id) ch
    LEFT JOIN public.receipt_anchor_timestamps s ON s.batch_id = b.id AND s.outcome = 'stamped'
    LEFT JOIN LATERAL (
      SELECT t.state FROM public.receipt_anchor_timestamp_events t
       WHERE t.batch_id = b.id ORDER BY t.seq DESC LIMIT 1) last ON true
   WHERE b.id = ANY (p_batches) AND ch.chains IS NOT NULL
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION anchor_records(uuid[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION anchor_records(uuid[]) TO levyrail_app;
