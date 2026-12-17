-- ADR-023 §2, §3, §6 and §6.1 (PR 3b-iii of §10 item 3): the build of a daily batch. The worker
-- reads the eligible signatures (anchor_batch_input), builds the tree, and hands it back
-- (record_anchor_batch). The database stores a batch only after it has rebuilt every real leaf and
-- its path to the root itself, so a bug in the worker cannot store a proof that does not check.
-- Only levyrail_worker calls the two public functions, with a live claim of an anchor_build job.
--
-- Shape (where §6 leaves it to C1; C4 accepted the cut rule in levyrail-ops #1 7781232507):
-- * The next cut, one definition (anchor_next_cut), used by both functions: the later of the
--   latest batch's cut_at + 24 hours and the midnight UTC after the oldest eligible signature, if
--   that is at or before today's midnight UTC; otherwise nothing is built. So missed days are built
--   one batch per day, oldest first, never folded; a day with no eligible signature gets no batch.
--   All arithmetic is on timestamptz in UTC (date_trunc(..., 'UTC'), + 24 hours, a UTC day being
--   24 hours), whatever the session's TimeZone.
-- * Eligible (§6): no leaf yet, the org not erased, the action not sandbox. A test-network action
--   (ADR-019 §2.9) is never signed today and has no stored mark yet; the check joins this list
--   when the mark is stored.
-- * The cap (§2.3: at most 2^20 leaves) never folds a day silently: when more than the cap have
--   signed_at before the next cut, anchor_batch_input refuses with LRA06 anchor_batch_too_large
--   (the worker defers the job and raises an alert); nothing moves to a later label.
-- * The JWS is rebuilt in SQL exactly as the API serves it (apps/api/src/receipt-signing-fields.ts):
--   base64url without padding of the JCS header {"alg":"EdDSA","kid":…,"typ":"levyrail-receipt+jws"},
--   of the payload and of the signature, joined by dots. A kid has no character JSON escapes (0114).
-- * The leaves come as jsonb, an array of {signature_id, leaf_index, salt, path}, salt and path in
--   lower-case hex. path is the sibling hashes from the leaf's level up to the root's children
--   (RFC 9162 §2.1.3 for a tree whose size is a power of two): at each level the leaf's side is
--   the low bit of its index at that level.
-- * Every check of §6 (the cut, no batch for the period, tree_size the smallest power of two of at
--   least 16 and the leaf count, eligibility and signed_at before the cut, the leaf hash, the path,
--   distinct indexes below tree_size, distinct signatures) and the leaf order of §2.2 (by leaf hash,
--   so a real leaf with a higher hash never has a lower index) fail as one refusal, LRA07
--   anchor_batch_mismatch, which stores nothing (§3).
-- * In one transaction (rule 3): the batch, its leaves, the event `built` (seq 1), then per chain
--   asked, in the order given, an event `pending` and a queued anchor_send job. The build job stays
--   claimed: the worker builds the next missed day under the same claim. When anchor_batch_input
--   returns nothing, the worker finishes the job if a batch cut at today's UTC midnight exists, and
--   otherwise defers it to the next 00:15 UTC (a day with nothing to build; 0123's header).
-- * A batch holds every eligible signature signed before its cut, no fewer: a subset is LRA07, and
--   more than the cap is LRA06 here too, so a worker that drops rows cannot fold a day.
-- * The chains are the worker's configured ones (LEVYRAIL_ANCHOR_CHAINS, §3): at least one, no
--   repeat, each one of §5.1's networks (the queue's own CHECK), and all test networks or all
--   mainnets (C4 S1 on #1531).
-- * One advisory lock (receipt_anchor_cut) serialises builds; a period is unique besides.
CREATE FUNCTION anchor_b64u(p bytea) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT pg_catalog.translate(
    pg_catalog.rtrim(pg_catalog.replace(pg_catalog.encode(p, 'base64'), E'\n', ''), '='), '+/', '-_')
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION anchor_b64u(bytea) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION anchor_jws(p_kid text, p_payload bytea, p_signature bytea) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT public.anchor_b64u(pg_catalog.convert_to(
           '{"alg":"EdDSA","kid":"' || p_kid || '","typ":"levyrail-receipt+jws"}', 'UTF8'))
         || '.' || public.anchor_b64u(p_payload) || '.' || public.anchor_b64u(p_signature)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION anchor_jws(text, bytea, bytea) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION anchor_cap() RETURNS integer
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$ SELECT 1048576 $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION anchor_cap() FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION anchor_eligible_signatures() RETURNS SETOF receipt_signatures
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT s.* FROM public.receipt_signatures s
    JOIN public.actions a ON a.id = s.action_id AND a.org_id = s.org_id
   WHERE NOT a.sandbox
     AND NOT EXISTS (SELECT 1 FROM public.receipt_anchor_leaves l WHERE l.signature_id = s.id)
     AND NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = s.org_id)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION anchor_eligible_signatures() FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION anchor_next_cut() RETURNS timestamptz
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  today timestamptz := pg_catalog.date_trunc('day', pg_catalog.now(), 'UTC');
  latest timestamptz;
  oldest timestamptz;
  next_cut timestamptz;
BEGIN
  SELECT max(b.cut_at) INTO latest FROM public.receipt_anchor_batches b;
  SELECT min(s.signed_at) INTO oldest FROM public.anchor_eligible_signatures() s;
  IF oldest IS NULL THEN
    RETURN NULL;
  END IF;
  next_cut := pg_catalog.date_trunc('day', oldest, 'UTC') + interval '24 hours';
  IF latest IS NOT NULL AND latest + interval '24 hours' > next_cut THEN
    next_cut := latest + interval '24 hours';
  END IF;
  IF next_cut > today THEN
    RETURN NULL;
  END IF;
  RETURN next_cut;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION anchor_next_cut() FROM PUBLIC;
--> statement-breakpoint
-- The root a path reaches from a leaf hash at an index (RFC 9162 §2.1, a power-of-two tree).
CREATE FUNCTION anchor_path_root(p_leaf bytea, p_index integer, p_path bytea) RETURNS bytea
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  h bytea := p_leaf;
  i integer := p_index;
  sib bytea;
BEGIN
  FOR k IN 0 .. pg_catalog.octet_length(p_path) / 32 - 1 LOOP
    sib := pg_catalog.substr(p_path, k * 32 + 1, 32);
    IF i % 2 = 0 THEN
      h := pg_catalog.sha256('\x01'::bytea || h || sib);
    ELSE
      h := pg_catalog.sha256('\x01'::bytea || sib || h);
    END IF;
    i := i / 2;
  END LOOP;
  RETURN h;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION anchor_path_root(bytea, integer, bytea) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION anchor_build_claim(p_job uuid, p_claim uuid) RETURNS receipt_anchor_jobs
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.receipt_anchor_jobs%ROWTYPE;
BEGIN
  j := public.anchor_job_claim(p_job, p_claim);
  IF j.kind <> 'anchor_build' THEN
    RAISE EXCEPTION 'anchor job %: only an anchor_build job builds a batch', p_job
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN j;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION anchor_build_claim(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION anchor_batch_input(p_job uuid, p_claim uuid)
RETURNS TABLE (cut_at timestamptz, signature_id uuid, jws text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  next_cut timestamptz;
BEGIN
  PERFORM public.anchor_build_claim(p_job, p_claim);
  next_cut := public.anchor_next_cut();
  IF next_cut IS NULL THEN
    RETURN;
  END IF;
  IF (SELECT count(*) FROM public.anchor_eligible_signatures() s WHERE s.signed_at < next_cut)
     > public.anchor_cap() THEN
    RAISE EXCEPTION 'anchor_batch_too_large' USING ERRCODE = 'LRA06';
  END IF;
  RETURN QUERY
    SELECT next_cut, s.id, public.anchor_jws(s.kid, s.payload, s.signature)
      FROM public.anchor_eligible_signatures() s
     WHERE s.signed_at < next_cut
     ORDER BY s.signed_at, s.id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION anchor_batch_input(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION anchor_batch_input(uuid, uuid) TO levyrail_worker;
--> statement-breakpoint
CREATE FUNCTION record_anchor_batch(p_job uuid, p_claim uuid, p_cut_at timestamptz,
  p_tree_size integer, p_root bytea, p_leaves jsonb, p_chains text[]) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.receipt_anchor_jobs%ROWTYPE;
  n integer;
  due integer;
  size_ integer := 16;
  depth integer := 4;
  all_ok boolean;
  batch_id_ uuid := pg_catalog.gen_random_uuid();
  seq_ integer := 1;
  c text;
BEGIN
  j := public.anchor_build_claim(p_job, p_claim);
  IF p_chains IS NULL OR pg_catalog.cardinality(p_chains) = 0
     OR pg_catalog.array_position(p_chains, NULL) IS NOT NULL
     OR (SELECT count(DISTINCT x) FROM pg_catalog.unnest(p_chains) x) <> pg_catalog.cardinality(p_chains)
     OR p_leaves IS NULL OR pg_catalog.jsonb_typeof(p_leaves) <> 'array'
     OR p_cut_at IS NULL OR p_tree_size IS NULL OR p_root IS NULL THEN
    RAISE EXCEPTION 'record_anchor_batch: a cut, a tree, a leaf array and at least one chain, no repeat'
      USING ERRCODE = 'check_violation';
  END IF;
  -- One kind of network per batch (§5.1, the receipt contract's oneKind): all test networks or all
  -- mainnets, so no receipt carries anchors a reader rejects and no mainnet fee pays for one.
  IF (SELECT count(DISTINCT x IN ('eip155:84532', 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1'))
        FROM pg_catalog.unnest(p_chains) x) > 1 THEN
    RAISE EXCEPTION 'record_anchor_batch: the chains are all test networks or all mainnets'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('receipt_anchor_cut', 0));
  n := pg_catalog.jsonb_array_length(p_leaves);
  WHILE size_ < n LOOP
    size_ := size_ * 2;
    depth := depth + 1;
  END LOOP;
  IF n = 0 OR n > public.anchor_cap() OR p_tree_size <> size_
     OR pg_catalog.octet_length(p_root) <> 32
     OR p_cut_at IS DISTINCT FROM public.anchor_next_cut()
     OR EXISTS (SELECT 1 FROM public.receipt_anchor_batches b
                 WHERE b.period = (p_cut_at AT TIME ZONE 'UTC')::date - 1) THEN
    RAISE EXCEPTION 'anchor_batch_mismatch' USING ERRCODE = 'LRA07';
  END IF;
  -- The batch takes every eligible signature before its cut: no subset, so no fold (§6.1).
  SELECT count(*) INTO due FROM public.anchor_eligible_signatures() s WHERE s.signed_at < p_cut_at;
  IF due > public.anchor_cap() THEN
    RAISE EXCEPTION 'anchor_batch_too_large' USING ERRCODE = 'LRA06';
  END IF;
  DROP TABLE IF EXISTS pg_temp.anchor_leaf_in;
  CREATE TEMP TABLE anchor_leaf_in ON COMMIT DROP AS
    SELECT x.signature_id, x.leaf_index, x.salt AS salt_hex, x.path AS path_hex,
           NULL::bytea AS salt, NULL::bytea AS path, NULL::bytea AS leaf_hash,
           NULL::uuid AS org_id, NULL::uuid AS action_id, false AS ok
      FROM pg_catalog.jsonb_to_recordset(p_leaves)
             AS x(signature_id uuid, leaf_index integer, salt text, path text);
  UPDATE pg_temp.anchor_leaf_in l
     SET salt = pg_catalog.decode(l.salt_hex, 'hex'), path = pg_catalog.decode(l.path_hex, 'hex')
   WHERE l.salt_hex ~ '^[0-9a-f]{64}$' AND l.path_hex ~ '^[0-9a-f]+$'
     AND pg_catalog.length(l.path_hex) = depth * 64;
  UPDATE pg_temp.anchor_leaf_in l
     SET org_id = s.org_id, action_id = s.action_id,
         leaf_hash = pg_catalog.sha256('\x00'::bytea || l.salt
                       || pg_catalog.convert_to(public.anchor_jws(s.kid, s.payload, s.signature), 'UTF8'))
    FROM public.anchor_eligible_signatures() s
   WHERE s.id = l.signature_id AND s.signed_at < p_cut_at AND l.salt IS NOT NULL;
  UPDATE pg_temp.anchor_leaf_in l SET ok = true
   WHERE l.leaf_hash IS NOT NULL AND l.leaf_index >= 0 AND l.leaf_index < size_
     AND public.anchor_path_root(l.leaf_hash, l.leaf_index, l.path) = p_root;
  SELECT bool_and(l.ok) AND n = due
         AND count(DISTINCT l.signature_id) = n AND count(DISTINCT l.leaf_index) = n
    INTO all_ok FROM pg_temp.anchor_leaf_in l;
  IF all_ok IS NOT TRUE OR EXISTS (
       SELECT 1 FROM (SELECT l.leaf_index,
                             pg_catalog.lag(l.leaf_index) OVER (ORDER BY l.leaf_hash) AS before
                        FROM pg_temp.anchor_leaf_in l) o
        WHERE o.before > o.leaf_index) THEN
    RAISE EXCEPTION 'anchor_batch_mismatch' USING ERRCODE = 'LRA07';
  END IF;
  INSERT INTO public.receipt_anchor_batches (id, period, cut_at, tree_size, root, build_job_id)
    VALUES (batch_id_, (p_cut_at AT TIME ZONE 'UTC')::date - 1, p_cut_at, size_, p_root, j.id);
  INSERT INTO public.receipt_anchor_leaves (id, org_id, signature_id, action_id, batch_id,
      leaf_index, leaf_hash, salt, path)
    SELECT pg_catalog.gen_random_uuid(), l.org_id, l.signature_id, l.action_id, batch_id_,
           l.leaf_index, l.leaf_hash, l.salt, l.path
      FROM pg_temp.anchor_leaf_in l ORDER BY l.leaf_index;
  INSERT INTO public.receipt_anchor_events (id, batch_id, chain, seq, state, made_by)
    VALUES (pg_catalog.gen_random_uuid(), batch_id_, NULL, seq_, 'built', 'worker');
  FOREACH c IN ARRAY p_chains LOOP
    seq_ := seq_ + 1;
    INSERT INTO public.receipt_anchor_events (id, batch_id, chain, seq, state, made_by)
      VALUES (pg_catalog.gen_random_uuid(), batch_id_, c, seq_, 'pending', 'worker');
    INSERT INTO public.receipt_anchor_jobs (id, kind, batch_id, chain, status, run_after)
      VALUES (pg_catalog.gen_random_uuid(), 'anchor_send', batch_id_, c, 'queued',
              pg_catalog.clock_timestamp());
  END LOOP;
  DROP TABLE pg_temp.anchor_leaf_in;
  RETURN batch_id_;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION record_anchor_batch(uuid, uuid, timestamptz, integer, bytea, jsonb, text[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION record_anchor_batch(uuid, uuid, timestamptz, integer, bytea, jsonb, text[]) TO levyrail_worker;
