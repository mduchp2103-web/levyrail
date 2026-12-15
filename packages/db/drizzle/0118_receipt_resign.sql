-- ADR-018a PR 2b-iii (§2.7): re-signing after a revocation. Run by C2's ops script as the table
-- owner, in its own READ COMMITTED transaction after revoke_receipt_signing_key has committed, never in the revocation's own transaction (in
-- one REPEATABLE READ transaction with the revocation, the select would keep the first snapshot and
-- could miss a row a signer committed while the revocation waited); no runtime role may execute it. The
-- writer reads the key row FOR SHARE (0117), so a revocation waits for every signer in flight with
-- that key, and no signer stores a row with it afterwards: once the revocation has committed, the
-- set of actions this function selects can no longer grow.
--
-- It enqueues one receipt_resign job for every action whose LATEST receipt_version has signatures,
-- none of them by a key that is not revoked (a v1 signed by a retired key does not hide a v2 signed
-- only by the revoked one; a retired key's signatures stay valid), in an org that is not erased.
-- It never touches an action that was never signed (no back-signing, ADR-018 §7), nor a sandbox
-- action (never signed). A queued re-sign job of the action already covers it (ON CONFLICT DO
-- NOTHING on the one-queued index, 0115). Returns the number of jobs it queued. The org check is
-- defence in depth: erasure deletes an org's signatures with its marker (0114).
CREATE FUNCTION queue_receipt_resign() RETURNS integer
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  n integer;
BEGIN
  WITH latest AS (
    SELECT s.org_id, s.action_id, max(s.receipt_version) AS v
      FROM public.receipt_signatures s
     GROUP BY s.org_id, s.action_id
  ), stale AS (
    SELECT l.org_id, l.action_id
      FROM latest l
     WHERE NOT EXISTS (SELECT 1
                         FROM public.receipt_signatures s
                         JOIN public.receipt_signing_keys k ON k.kid = s.kid
                        WHERE s.action_id = l.action_id AND s.receipt_version = l.v
                          AND k.revoked_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = l.org_id)
  ), queued AS (
    INSERT INTO public.jobs (id, org_id, kind, action_id, run_after)
      SELECT gen_random_uuid(), t.org_id, 'receipt_resign', t.action_id, pg_catalog.clock_timestamp()
        FROM stale t
      ON CONFLICT DO NOTHING
      RETURNING 1
  )
  SELECT count(*)::integer INTO n FROM queued;
  RETURN n;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION queue_receipt_resign() FROM PUBLIC;
