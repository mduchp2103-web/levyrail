-- The daily batch takes confirmation signatures as a third kind (ADR-023 §2.1, third source; ADR-034
-- §3.3). The leaf is the same SHA-256(0x00 ‖ salt ‖ jws_ascii) over the confirmation's own JWS, whose
-- header's typ is levyrail-confirmation+jws, so no two kinds hash the same bytes.
-- * anchor_eligible_leaves() gains the confirmation signatures with no leaf, the org not erased,
--   and its receipt no sandbox one: the action's own flag, or that of the verification's key, as in the
--   branches of the receipts. A sandbox receipt has no signature to confirm today (0169): a second lock.
-- * record_anchor_batch is 0180's with one branch more at each place that names a kind: the leaves given
--   must be every eligible confirmation before the cut, each rebuilt with its own header.
-- * A worker that does not know the kind builds no batch on a day with a confirmation signature: its read
--   of the input refuses the unknown kind, and nothing is stored. So the worker that knows it goes first.
CREATE FUNCTION anchor_confirmation_jws(p_kid text, p_payload bytea, p_signature bytea) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT public.anchor_b64u(pg_catalog.convert_to(
           '{"alg":"EdDSA","kid":"' || p_kid || '","typ":"levyrail-confirmation+jws"}', 'UTF8'))
         || '.' || public.anchor_b64u(p_payload) || '.' || public.anchor_b64u(p_signature)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION anchor_confirmation_jws(text, bytea, bytea) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION anchor_eligible_leaves()
RETURNS TABLE (kind text, signature_id uuid, org_id uuid, signed_at timestamptz, jws text)
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT 'receipt'::text, s.id, s.org_id, s.signed_at, public.anchor_jws(s.kid, s.payload, s.signature)
    FROM public.anchor_eligible_signatures() s
  UNION ALL
  SELECT 'verification'::text, s.id, s.org_id, s.signed_at,
         public.anchor_verification_jws(s.kid, s.payload, s.signature)
    FROM public.verification_signatures s
    JOIN public.verifications v ON v.id = s.verification_id AND v.org_id = s.org_id
   WHERE NOT EXISTS (SELECT 1 FROM public.verification_anchor_leaves l
                      WHERE l.verification_signature_id = s.id)
     AND NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = s.org_id)
     AND NOT EXISTS (SELECT 1 FROM public.api_keys k WHERE k.id = v.api_key_id AND k.sandbox)
  UNION ALL
  SELECT 'confirmation'::text, s.id, s.org_id, s.signed_at,
         public.anchor_confirmation_jws(s.kid, s.payload, s.signature)
    FROM public.confirmation_signatures s
    JOIN public.receipt_confirmations c ON c.id = s.confirmation_id AND c.org_id = s.org_id
   WHERE NOT EXISTS (SELECT 1 FROM public.confirmation_anchor_leaves l
                      WHERE l.confirmation_signature_id = s.id)
     AND NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = s.org_id)
     AND NOT EXISTS (SELECT 1 FROM public.actions a WHERE a.id = c.action_id AND a.sandbox)
     AND NOT EXISTS (SELECT 1 FROM public.verifications v JOIN public.api_keys k ON k.id = v.api_key_id
                      WHERE v.id = c.verification_id AND k.sandbox)
$$;
--> statement-breakpoint
-- 0180's, with the leaves of the three kinds; every other check is unchanged.
CREATE OR REPLACE FUNCTION record_anchor_batch(p_job uuid, p_claim uuid, p_cut_at timestamptz,
  p_tree_size integer, p_root bytea, p_leaves jsonb, p_chains text[]) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.receipt_anchor_jobs%ROWTYPE;
  n integer;
  due_receipt integer;
  due_verification integer;
  due_confirmation integer;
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
  -- The batch takes every eligible signature of each kind before its cut: no subset of any
  -- kind, and no leaf of one kind standing in for another (§6.1; C4's point 3).
  SELECT count(*) FILTER (WHERE s.kind = 'receipt'), count(*) FILTER (WHERE s.kind = 'verification'),
         count(*) FILTER (WHERE s.kind = 'confirmation')
    INTO due_receipt, due_verification, due_confirmation
    FROM public.anchor_eligible_leaves() s WHERE s.signed_at < p_cut_at;
  IF due_receipt + due_verification + due_confirmation > public.anchor_cap() THEN
    RAISE EXCEPTION 'anchor_batch_too_large' USING ERRCODE = 'LRA06';
  END IF;
  DROP TABLE IF EXISTS pg_temp.anchor_leaf_in;
  CREATE TEMP TABLE anchor_leaf_in ON COMMIT DROP AS
    SELECT CASE WHEN e ? 'kind' THEN e ->> 'kind' ELSE 'receipt' END AS kind,
           x.signature_id, x.leaf_index, x.salt AS salt_hex, x.path AS path_hex,
           NULL::bytea AS salt, NULL::bytea AS path, NULL::bytea AS leaf_hash,
           NULL::uuid AS org_id, NULL::uuid AS parent_id, false AS ok
      FROM pg_catalog.jsonb_array_elements(p_leaves) e,
           LATERAL pg_catalog.jsonb_to_record(CASE WHEN pg_catalog.jsonb_typeof(e) = 'object'
                                                   THEN e ELSE '{}'::jsonb END)
             AS x(signature_id uuid, leaf_index integer, salt text, path text);
  UPDATE pg_temp.anchor_leaf_in l
     SET salt = pg_catalog.decode(l.salt_hex, 'hex'), path = pg_catalog.decode(l.path_hex, 'hex')
   WHERE l.salt_hex ~ '^[0-9a-f]{64}$' AND l.path_hex ~ '^[0-9a-f]+$'
     AND pg_catalog.length(l.path_hex) = depth * 64;
  -- Each leaf is rebuilt from its own kind's stored parts and header only.
  UPDATE pg_temp.anchor_leaf_in l
     SET org_id = s.org_id,
         leaf_hash = pg_catalog.sha256('\x00'::bytea || l.salt || pg_catalog.convert_to(s.jws, 'UTF8'))
    FROM public.anchor_eligible_leaves() s
   WHERE s.kind = l.kind AND s.signature_id = l.signature_id AND s.signed_at < p_cut_at
     AND l.salt IS NOT NULL;
  UPDATE pg_temp.anchor_leaf_in l SET parent_id = s.action_id
    FROM public.receipt_signatures s WHERE l.kind = 'receipt' AND s.id = l.signature_id;
  UPDATE pg_temp.anchor_leaf_in l SET parent_id = s.verification_id
    FROM public.verification_signatures s WHERE l.kind = 'verification' AND s.id = l.signature_id;
  UPDATE pg_temp.anchor_leaf_in l SET parent_id = s.confirmation_id
    FROM public.confirmation_signatures s WHERE l.kind = 'confirmation' AND s.id = l.signature_id;
  UPDATE pg_temp.anchor_leaf_in l SET ok = true
   WHERE l.leaf_hash IS NOT NULL AND l.parent_id IS NOT NULL
     AND l.leaf_index >= 0 AND l.leaf_index < size_
     AND public.anchor_path_root(l.leaf_hash, l.leaf_index, l.path) = p_root;
  SELECT bool_and(l.ok)
         AND count(*) FILTER (WHERE l.kind = 'receipt') = due_receipt
         AND count(*) FILTER (WHERE l.kind = 'verification') = due_verification
         AND count(*) FILTER (WHERE l.kind = 'confirmation') = due_confirmation
         AND count(DISTINCT (l.kind, l.signature_id)) = n AND count(DISTINCT l.leaf_index) = n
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
    SELECT pg_catalog.gen_random_uuid(), l.org_id, l.signature_id, l.parent_id, batch_id_,
           l.leaf_index, l.leaf_hash, l.salt, l.path
      FROM pg_temp.anchor_leaf_in l WHERE l.kind = 'receipt' ORDER BY l.leaf_index;
  INSERT INTO public.verification_anchor_leaves (id, org_id, verification_signature_id,
      verification_id, batch_id, leaf_index, leaf_hash, salt, path)
    SELECT pg_catalog.gen_random_uuid(), l.org_id, l.signature_id, l.parent_id, batch_id_,
           l.leaf_index, l.leaf_hash, l.salt, l.path
      FROM pg_temp.anchor_leaf_in l WHERE l.kind = 'verification' ORDER BY l.leaf_index;
  INSERT INTO public.confirmation_anchor_leaves (id, org_id, confirmation_signature_id,
      confirmation_id, batch_id, leaf_index, leaf_hash, salt, path)
    SELECT pg_catalog.gen_random_uuid(), l.org_id, l.signature_id, l.parent_id, batch_id_,
           l.leaf_index, l.leaf_hash, l.salt, l.path
      FROM pg_temp.anchor_leaf_in l WHERE l.kind = 'confirmation' ORDER BY l.leaf_index;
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
