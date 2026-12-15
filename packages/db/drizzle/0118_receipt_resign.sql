-- ADR-018a PR 2b-iii (§2.7): re-signing after a revocation. Run by C2's ops script as the table
-- owner, in its own READ COMMITTED transaction after revoke_receipt_signing_key has committed,
-- never in the revocation's own transaction; no runtime role may execute it. The writer reads the
-- key row FOR SHARE (0117), so a revocation waits for every signer in flight with that key, and no
-- signer stores a row with it afterwards: once the revocation has committed, the set of actions
-- this function selects can no longer grow. Under REPEATABLE READ a statement would keep an older
-- snapshot and miss a row a signer committed while the revocation waited, so only READ COMMITTED
-- may call it (C4 S1 on #1436).
--
-- It enqueues one receipt_resign job for each action whose LATEST receipt_version has signatures,
-- none of them by a key that is not revoked (a v1 signed by a retired key does not hide a v2 signed
-- only by the revoked one; a retired key's signatures stay valid), in an org that is not erased.
-- It never touches an action that was never signed (no back-signing, ADR-018 §7), nor a sandbox
-- action (never signed). The org check is defence in depth: erasure deletes an org's signatures
-- with its marker (0114).
--
-- Batches (C4 S3): the scan starts from the revoked keys' rows (receipt_signatures_kid_idx), skips
-- actions that already have a queued re-sign job, and takes at most p_limit actions in action id
-- order. The ops script calls it until it returns 0. Each call holds its locks only for its batch.
--
-- Lock order (C4 S2): defer_job (0115) locks the action FOR UPDATE and then writes a queued job.
-- This function locks its batch's actions FOR KEY SHARE, in id order, before it inserts, so it
-- either waits for a deferral in flight (whose queued job then makes its insert a no-op, ON
-- CONFLICT DO NOTHING on the one-queued index) or makes that deferral wait and end the claimed job
-- as done. It never holds an uncommitted queued row while it waits for an action lock.
--
-- SECURITY INVOKER on purpose: guard_receipt_jobs (0115) lets only the owner of jobs insert these
-- kinds, so a caller that is not the owner (a superuser included) is refused there. Returns the
-- number of jobs it queued.
CREATE FUNCTION queue_receipt_resign(p_limit integer DEFAULT 500) RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  ids uuid[];
  n integer;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION 'queue_receipt_resign: call it in a READ COMMITTED transaction'
      USING ERRCODE = 'feature_not_supported';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10000 THEN
    RAISE EXCEPTION 'queue_receipt_resign: limit must be 1 to 10000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT coalesce(pg_catalog.array_agg(b.action_id ORDER BY b.action_id), '{}') INTO ids
    FROM (SELECT c.action_id
            FROM (SELECT DISTINCT s.action_id, s.org_id
                    FROM public.receipt_signing_keys k
                    JOIN public.receipt_signatures s ON s.kid = k.kid
                   WHERE k.revoked_at IS NOT NULL) c
           WHERE NOT EXISTS (SELECT 1
                               FROM public.receipt_signatures g
                               JOIN public.receipt_signing_keys gk ON gk.kid = g.kid
                              WHERE g.action_id = c.action_id AND gk.revoked_at IS NULL
                                AND g.receipt_version = (SELECT max(m.receipt_version)
                                                           FROM public.receipt_signatures m
                                                          WHERE m.action_id = c.action_id))
             AND NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = c.org_id)
             AND NOT EXISTS (SELECT 1 FROM public.jobs q
                              WHERE q.action_id = c.action_id AND q.kind = 'receipt_resign'
                                AND q.status = 'queued')
           ORDER BY c.action_id
           LIMIT p_limit) b;
  IF pg_catalog.cardinality(ids) = 0 THEN
    RETURN 0;
  END IF;
  PERFORM 1 FROM public.actions a WHERE a.id = ANY (ids) ORDER BY a.id FOR KEY SHARE;
  INSERT INTO public.jobs (id, org_id, kind, action_id, run_after)
    SELECT gen_random_uuid(), a.org_id, 'receipt_resign', a.id, pg_catalog.clock_timestamp()
      FROM public.actions a
     WHERE a.id = ANY (ids)
    ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION queue_receipt_resign(integer) FROM PUBLIC;
