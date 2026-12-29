-- ADR-034 §4.2: the builder and the writer of an evidence pack's signed list. The worker makes the files
-- from the stored rows and lists them; it never chooses what is signed. evidence_pack_sign_input takes the
-- list and gives back the payload, and record_evidence_pack stores only bytes that this same builder gives.
-- The refusals are the classes of ADR-018a §2.4 (LRR02, LRR03, LRR04).
--
-- What the database checks of a list: its exact form (closed keys, codes and paths, sorted, no path twice,
-- the rules of its audience), that it is of this job's receipt and audience, that it holds the receipt's
-- signatures and every signed confirmation or withdrawal and no other (a public list of a receipt whose
-- signature names the owner's host: none of them, and no anchor), and that it has its PDF (§4.3), with the
-- PDF against its entry. The hash of any other file is the worker's: a download compares the list with the
-- rows again (§4.2).
CREATE FUNCTION evidence_pack_is_public(p_action uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT coalesce((SELECT p.public FROM public.receipt_publications p WHERE p.action_id = p_action
                    ORDER BY p.seq DESC LIMIT 1) AND public.receipt_publishable(p_action), false)
$$;
--> statement-breakpoint
-- Whether the public view of an action may hold its signatures (ADR-037 §4, `host_private`; ADR-034 §3.2). A
-- receipt that rests on a connector read signs `target.host`. Unless that is one of the providers' own
-- hosts (PUBLIC_PROVIDER_HOSTS in packages/contracts), it names the owner, and then neither the receipt's
-- JWS nor a confirmation's (which holds the hash of that payload) nor an anchor of either is public. The
-- builder of the public pack asks this same function. It reads with the caller's own rights, so a session
-- that does not see the action is told no: rows it cannot see must never read as "nothing to hide".
CREATE FUNCTION receipt_signatures_public(p_action uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.actions a WHERE a.id = p_action)
     AND (NOT EXISTS (SELECT 1 FROM public.verification_results r
                      WHERE r.action_id = p_action AND r."check" = 'connector_read')
      OR NOT EXISTS (
        SELECT 1 FROM public.receipt_signatures s
         WHERE s.action_id = p_action
           AND (pg_catalog.convert_from(s.payload, 'UTF8')::jsonb->'target'->>'host' = ANY (ARRAY[
                 'api.mailchimp.com', 'api.notion.com', 'api.stripe.com', 'api.webflow.com', 'discord.com',
                 'graph.microsoft.com', 'searchconsole.googleapis.com', 'slack.com'])) IS NOT TRUE))
$$;
--> statement-breakpoint
-- The `files` of a manifest.json in its exact v1 form, or null. A re-check has no rows yet, so its code is
-- refused here although v1 knows it.
CREATE FUNCTION evidence_pack_files(p_manifest bytea, p_kind text, p_receipt uuid, p_audience text) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  day CONSTANT text := '[0-9]{4}-[0-9]{2}-[0-9]{2}';
  label CONSTANT text := '[a-z][a-z0-9_]{0,63}';
  txt text;
  doc jsonb;
  good boolean;
BEGIN
  IF p_manifest IS NULL OR pg_catalog.octet_length(p_manifest) > 26214400 THEN
    RETURN NULL;
  END IF;
  BEGIN
    txt := pg_catalog.convert_from(p_manifest, 'UTF8');
    doc := txt::jsonb;
  EXCEPTION WHEN OTHERS THEN
    RETURN NULL;
  END;
  IF (pg_catalog.jsonb_typeof(doc) = 'object' AND pg_catalog.octet_length(txt) = pg_catalog.char_length(txt)
      AND txt = public.receipt_jcs(doc) AND pg_catalog.jsonb_typeof(doc->'files') = 'array'
      AND doc - 'files' = pg_catalog.jsonb_build_object('schema', 'levyrail.evidence_pack_manifest.v1',
                            'receipt_kind', p_kind, 'receipt_id', p_receipt::text, 'audience', p_audience)) IS NOT TRUE THEN
    RETURN NULL;
  END IF;
  -- one row per entry, then the rules of the whole list; anything not true is false
  SELECT pg_catalog.count(*) BETWEEN 1 AND 10000
     AND pg_catalog.bool_and(coalesce(e.shape AND e.named AND e.dated AND e.sized AND e.sorted, false))
     AND pg_catalog.sum(e.bytes) <= 262144000
     AND pg_catalog.bool_or(e.path = 'README.txt') AND pg_catalog.bool_or(e.path = 'receipt.json')
     AND pg_catalog.bool_or(e.path = 'summary.pdf')
    INTO good
    FROM (
      SELECT f.path, f.meaning,
             CASE WHEN pg_catalog.jsonb_typeof(f.x) = 'object' THEN
               (SELECT pg_catalog.string_agg(k, ',' ORDER BY k COLLATE "C") = 'meaning,path,sha256,size'
                  FROM pg_catalog.jsonb_object_keys(f.x) k) END AS shape,
             CASE f.meaning
               WHEN 'readme' THEN f.path = 'README.txt'
               WHEN 'receipt' THEN f.path = 'receipt.json'
               WHEN 'receipt_signature' THEN f.path = 'receipt.jws'
               WHEN 'public_keys' THEN f.path = 'jwks.json'
               WHEN 'summary' THEN f.path = 'summary.pdf'
               WHEN 'merkle_inclusion' THEN f.path ~ ('^anchors/' || day || '\.json$')
               WHEN 'merkle_root' THEN f.path ~ ('^anchors/' || day || '\.root$')
               WHEN 'timestamp_token' THEN f.path ~ ('^anchors/' || day || '\.tst$')
               WHEN 'confirmation' THEN f.path ~ '^confirmations/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.jws$'
               WHEN 'evidence' THEN p_audience <> 'public' AND f.path ~ ('^evidence/' || label || '\.json$')
               WHEN 'snapshot' THEN p_audience <> 'public' AND f.path ~ ('^snapshot/' || label || '\.json$')
             END AS named,
             f.path !~ '^anchors/' OR pg_catalog.pg_input_is_valid(pg_catalog.substr(f.path, 9, 10), 'date') AS dated,
             -- a snapshot is withheld in the private_withheld list, and nothing else ever is
             CASE WHEN f.meaning = 'snapshot' AND p_audience = 'private_withheld'
                  THEN f.x->'size' = 'null'::jsonb AND f.x->'sha256' = 'null'::jsonb
                  ELSE pg_catalog.jsonb_typeof(f.x->'size') = 'string' AND f.x->>'size' ~ '^(0|[1-9][0-9]{0,7})$'
                       AND pg_catalog.jsonb_typeof(f.x->'sha256') = 'string' AND f.x->>'sha256' ~ '^[0-9a-f]{64}$'
                       AND f.bytes <= 26214400 END AS sized,
             pg_catalog.lag(f.path) OVER (ORDER BY f.n) IS NULL
               OR (pg_catalog.lag(f.path) OVER (ORDER BY f.n)) COLLATE "C" < f.path COLLATE "C" AS sorted,
             f.bytes
        FROM (SELECT y.n, y.x, y.x->>'path' AS path, y.x->>'meaning' AS meaning,
                     CASE WHEN y.x->>'size' ~ '^[0-9]{1,8}$' THEN (y.x->>'size')::bigint ELSE 0 END AS bytes
                FROM pg_catalog.jsonb_array_elements(doc->'files') WITH ORDINALITY y(x, n)) f) e;
  RETURN CASE WHEN good THEN doc->'files' END;
END
$$;
--> statement-breakpoint
-- The payload of levyrail.evidence_pack.v1 without iss, from the list and the rows as they are now.
CREATE FUNCTION evidence_pack_payload_core(p_job evidence_pack_sign_jobs, p_manifest bytea, p_summary bytea)
RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  kind text := CASE WHEN p_job.action_id IS NULL THEN 'verification' ELSE 'action' END;
  receipt uuid := coalesce(p_job.action_id, p_job.verification_id);
  files jsonb := public.evidence_pack_files(p_manifest, kind, receipt, p_job.audience);
  shown boolean := p_job.audience <> 'public' OR public.receipt_signatures_public(p_job.action_id);
BEGIN
  IF files IS NULL OR pg_catalog.octet_length(p_summary) = 0
     OR (SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(f->'size', f->'sha256'))
           FROM pg_catalog.jsonb_array_elements(files) f WHERE f->>'path' = 'summary.pdf')
        IS DISTINCT FROM pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_array(
          pg_catalog.octet_length(p_summary)::text, pg_catalog.encode(pg_catalog.sha256(p_summary), 'hex'))) THEN
    RAISE EXCEPTION 'evidence_pack: malformed list' USING ERRCODE = 'check_violation';
  END IF;
  IF (p_job.audience = 'public' AND NOT public.evidence_pack_is_public(p_job.action_id))
     OR (NOT shown AND EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(files) f
                                WHERE f->>'meaning' IN ('merkle_inclusion', 'merkle_root', 'timestamp_token')))
     OR (SELECT pg_catalog.array_agg(f->>'path' ORDER BY f->>'path' COLLATE "C")
           FROM pg_catalog.jsonb_array_elements(files) f WHERE f->>'meaning' IN ('confirmation', 'receipt_signature'))
        IS DISTINCT FROM
        (SELECT pg_catalog.array_agg(p.path ORDER BY p.path COLLATE "C") FROM (
           SELECT 'confirmations/' || c.id::text || '.jws' AS path FROM public.receipt_confirmations c
            WHERE (c.action_id = p_job.action_id OR c.verification_id = p_job.verification_id)
              AND EXISTS (SELECT 1 FROM public.confirmation_signatures s WHERE s.confirmation_id = c.id)
           UNION ALL
           SELECT 'receipt.jws' WHERE EXISTS (SELECT 1 FROM public.receipt_signatures s WHERE s.action_id = p_job.action_id)
              OR EXISTS (SELECT 1 FROM public.verification_signatures s WHERE s.verification_id = p_job.verification_id)) p WHERE shown) THEN
    RAISE EXCEPTION 'receipt_content_changed' USING ERRCODE = 'LRR03';
  END IF;
  RETURN pg_catalog.jsonb_build_object(
    'schema', 'levyrail.evidence_pack.v1',
    'receipt_kind', kind,
    'receipt_id', receipt::text,
    'audience', p_job.audience,
    'files_sha256', pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(public.receipt_jcs(files), 'UTF8')), 'hex'),
    'file_count', pg_catalog.jsonb_array_length(files)::text);
END
$$;
--> statement-breakpoint
-- The claim a signing call holds, as confirmation_sign_claim, and no job of an erased org. No job is ever
-- queued for a receipt that has no signed list, refused here too (defence in depth, as 0117).
CREATE FUNCTION evidence_pack_sign_claim(p_job uuid, p_claim uuid) RETURNS evidence_pack_sign_jobs
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.evidence_pack_sign_jobs%ROWTYPE;
BEGIN
  SELECT * INTO j FROM public.evidence_pack_sign_jobs WHERE id = p_job FOR UPDATE;
  IF NOT FOUND OR j.status <> 'claimed' OR j.claim_token IS DISTINCT FROM p_claim
     OR j.lease_until <= pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'job %: not a live signing claim', p_job USING ERRCODE = 'lock_not_available';
  END IF;
  IF EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = j.org_id) THEN
    RAISE EXCEPTION 'receipt_org_erased' USING ERRCODE = 'LRR02';
  END IF;
  IF NOT public.evidence_pack_signable(j.action_id, j.verification_id) THEN
    RAISE EXCEPTION 'evidence_pack: this receipt is not signed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN j;
END
$$;
--> statement-breakpoint
-- What the worker signs for the list it built, for the holder of a live claim only.
CREATE FUNCTION evidence_pack_sign_input(p_job uuid, p_claim uuid, p_manifest bytea, p_summary bytea) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT public.evidence_pack_payload_core(public.evidence_pack_sign_claim(p_job, p_claim), p_manifest, p_summary)
$$;
--> statement-breakpoint
-- The only writer of evidence_packs. The payload is byte for byte the canonical form of the builder's
-- content now, with the iss of a key active at the statement time. True: the list is stored and is the one
-- a pack serves; the list before it gives up its PDF. False: the latest list of this receipt and audience
-- is this one, signed by this key, and nothing is stored. Both end the job.
CREATE FUNCTION record_evidence_pack(p_job uuid, p_claim uuid, p_manifest bytea, p_summary bytea, p_payload bytea,
                                     p_kid text, p_signature bytea)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.evidence_pack_sign_jobs%ROWTYPE;
  k public.receipt_signing_keys%ROWTYPE;
  last record;
  doc jsonb;
  st timestamptz := pg_catalog.statement_timestamp();
  fresh boolean;
BEGIN
  j := public.evidence_pack_sign_claim(p_job, p_claim);
  IF p_payload IS NULL OR p_kid IS NULL OR pg_catalog.length(p_signature) IS DISTINCT FROM 64 THEN
    RAISE EXCEPTION 'record_evidence_pack: malformed input' USING ERRCODE = 'check_violation';
  END IF;
  BEGIN
    doc := pg_catalog.convert_from(p_payload, 'UTF8')::jsonb;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'record_evidence_pack: malformed input' USING ERRCODE = 'check_violation';
  END;
  IF pg_catalog.jsonb_typeof(doc->'iss') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'record_evidence_pack: malformed input' USING ERRCODE = 'check_violation';
  END IF;
  -- the key at the statement time; FOR SHARE: a revocation waits for a signer in flight
  SELECT * INTO k FROM public.receipt_signing_keys WHERE kid = p_kid FOR SHARE;
  IF NOT FOUND OR k.activated_at > st OR k.retired_at IS NOT NULL OR k.revoked_at IS NOT NULL
     OR doc->>'iss' IS DISTINCT FROM k.issuer THEN
    RAISE EXCEPTION 'receipt_key_unusable' USING ERRCODE = 'LRR04';
  END IF;
  IF p_payload IS DISTINCT FROM pg_catalog.convert_to(public.receipt_jcs(
       public.evidence_pack_payload_core(j, p_manifest, p_summary)
       || pg_catalog.jsonb_build_object('iss', k.issuer)), 'UTF8') THEN
    RAISE EXCEPTION 'receipt_content_changed' USING ERRCODE = 'LRR03';
  END IF;
  -- one branch per kind, so that each reads its own index; never the old list or its PDF
  IF j.action_id IS NOT NULL THEN
    SELECT p.id, p.payload, p.kid INTO last FROM public.evidence_packs p
     WHERE p.audience = j.audience AND p.action_id = j.action_id ORDER BY p.seq DESC LIMIT 1;
  ELSE
    SELECT p.id, p.payload, p.kid INTO last FROM public.evidence_packs p
     WHERE p.audience = j.audience AND p.verification_id = j.verification_id ORDER BY p.seq DESC LIMIT 1;
  END IF;
  fresh := (last.payload = p_payload AND last.kid = p_kid) IS NOT TRUE;
  IF fresh THEN
    BEGIN
      INSERT INTO public.evidence_packs (id, org_id, action_id, verification_id, audience, manifest, summary_pdf,
                                         kid, payload, payload_sha256, signature)
        VALUES (pg_catalog.gen_random_uuid(), j.org_id, j.action_id, j.verification_id, j.audience, p_manifest,
                p_summary, p_kid, p_payload, pg_catalog.sha256(p_payload), p_signature);
    EXCEPTION WHEN SQLSTATE 'LRE01' THEN
      RAISE EXCEPTION 'receipt_org_erased' USING ERRCODE = 'LRR02';
    END;
    UPDATE public.evidence_packs p SET summary_pdf = NULL WHERE p.id = last.id AND p.summary_pdf IS NOT NULL;
  END IF;
  UPDATE public.evidence_pack_sign_jobs x SET status = 'done', lease_until = NULL, claim_token = NULL
   WHERE x.id = j.id;
  RETURN fresh;
END
$$;
--> statement-breakpoint
-- The claim holder ends a job that has nothing to sign: the org is erased, the receipt has no
-- signed list, or the public list's receipt is no longer public. Any other job is still signable (an error);
-- a stale claim changes nothing (false).
CREATE FUNCTION end_evidence_pack_sign_job(p_job uuid, p_claim uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.evidence_pack_sign_jobs%ROWTYPE;
BEGIN
  SELECT * INTO j FROM public.evidence_pack_sign_jobs WHERE id = p_job FOR UPDATE;
  IF NOT FOUND OR j.status <> 'claimed' OR j.claim_token IS DISTINCT FROM p_claim
     OR j.lease_until <= pg_catalog.clock_timestamp() THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = j.org_id)
     AND public.evidence_pack_signable(j.action_id, j.verification_id)
     AND (j.audience <> 'public' OR public.evidence_pack_is_public(j.action_id)) THEN
    RAISE EXCEPTION 'job %: still signable, not ended', p_job USING ERRCODE = 'check_violation';
  END IF;
  UPDATE public.evidence_pack_sign_jobs x SET status = 'cancelled', lease_until = NULL, claim_token = NULL
   WHERE x.id = j.id;
  RETURN true;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION evidence_pack_is_public(uuid), receipt_signatures_public(uuid), evidence_pack_files(bytea, text, uuid, text),
  evidence_pack_payload_core(evidence_pack_sign_jobs, bytea, bytea), evidence_pack_sign_claim(uuid, uuid),
  evidence_pack_sign_input(uuid, uuid, bytea, bytea),
  record_evidence_pack(uuid, uuid, bytea, bytea, bytea, text, bytea), end_evidence_pack_sign_job(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION receipt_signatures_public(uuid) TO levyrail_app;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION evidence_pack_sign_input(uuid, uuid, bytea, bytea),
  record_evidence_pack(uuid, uuid, bytea, bytea, bytea, text, bytea), end_evidence_pack_sign_job(uuid, uuid)
  TO levyrail_worker;
