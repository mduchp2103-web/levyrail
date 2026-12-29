-- ADR-032 §3.6 (plan §7 step 6, part 2): the builder and the writer of a verification's signature.
-- The worker signs what verification_sign_input returned plus iss, and hands the exact bytes to
-- record_verification_signature, which checks them against the same builder and stores them.
-- Refusals reuse the action receipt classes of ADR-018a §2.4: LRR01 receipt_already_signed, LRR02
-- receipt_org_erased, LRR03 receipt_content_changed, LRR04 receipt_key_unusable; anything else is
-- a plain error.
--
-- The payload of levyrail.verification_receipt.v1 without iss: exactly the other 17 keys of §3.6,
-- strings or null, no number. object_sha256 binds the object that was read (object_key), else the
-- caller's id; checks are every read of the verification as {check, result, checked_at}, ordered
-- as ADR-018 §2 (checked_at, check, result). Only for a decided verification. A decided row that can
-- never be signed (no object behind a VERIFIED or MISMATCH, an external of another form, a payload
-- over its size) is refused with LRV01 verification_unsignable: the worker ends its job and logs it.
CREATE FUNCTION verification_payload_core(p_verification uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v public.verifications%ROWTYPE;
  checks jsonb;
  core jsonb;
BEGIN
  SELECT * INTO v FROM public.verifications WHERE id = p_verification;
  IF NOT FOUND OR v.state <> 'done' OR v.verdict IS NULL THEN
    RAISE EXCEPTION 'verification_payload_core: only a decided verification is signed'
      USING ERRCODE = 'check_violation';
  END IF;
  -- with no object (neither read nor named) object_sha256 binds nothing: never for a verdict that
  -- claims an object was checked (VERIFIED, MISMATCH)
  IF v.object_key IS NULL AND v.object_id IS NULL AND v.verdict IN ('VERIFIED', 'MISMATCH') THEN
    RAISE EXCEPTION 'verification_unsignable: a % verification without an object is not signed', v.verdict
      USING ERRCODE = 'LRV01';
  END IF;
  -- a VERIFIED verdict names how it matched (§3.6: a verifier calls it malformed otherwise)
  IF v.verdict = 'VERIFIED' AND v.matched_by IS NULL THEN
    RAISE EXCEPTION 'verification_unsignable: a VERIFIED verification without matched_by is not signed'
      USING ERRCODE = 'LRV01';
  END IF;
  -- external holds printable ASCII strings only (§3.2); anything else has no payload form here
  IF v.external IS NOT NULL AND (pg_catalog.jsonb_typeof(v.external) <> 'object'
       OR EXISTS (SELECT 1 FROM pg_catalog.jsonb_each(v.external) e
                   WHERE pg_catalog.jsonb_typeof(e.value) <> 'string')) THEN
    RAISE EXCEPTION 'verification_unsignable: external has no payload form' USING ERRCODE = 'LRV01';
  END IF;
  SELECT coalesce(pg_catalog.jsonb_agg(x.item ORDER BY x.at COLLATE "C", x.chk COLLATE "C", x.res COLLATE "C"),
                  '[]'::jsonb)
    INTO checks
    FROM (SELECT public.receipt_time(c.checked_at) AS at, c."check" AS chk, c.result AS res,
                 pg_catalog.jsonb_build_object('check', c."check", 'result', c.result,
                                               'checked_at', public.receipt_time(c.checked_at)) AS item
            FROM public.verification_checks c WHERE c.verification_id = v.id) x;
  core := pg_catalog.jsonb_build_object(
    'schema', 'levyrail.verification_receipt.v1',
    'verification_id', v.id::text,
    'type', v.type,
    'provider', v.provider,
    'object_sha256', pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
                       v.provider || ':' || coalesce(v.object_key, v.object_id, ''), 'UTF8')), 'hex'),
    'since', public.receipt_time(v.since),
    'since_by', 'caller',
    'expected_sha256', v.expected_sha256,
    'verdict', v.verdict,
    'code', v.code,
    'checks', checks,
    'matched_by', v.matched_by,
    'failed', v.failed,
    'external_sha256', CASE WHEN v.external IS NULL THEN NULL
                            ELSE pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
                                   public.receipt_jcs(v.external), 'UTF8')), 'hex') END,
    'duplicate_of', v.duplicate_of::text,
    'rechecks_of', v.rechecks_of::text,
    'tier', v.tier);
  -- 16 KiB with iss (ADR-018 §2); 512 bytes are kept for iss, so a payload the builder gives always fits
  IF pg_catalog.octet_length(public.receipt_jcs(core)) > 16384 - 512 THEN
    RAISE EXCEPTION 'verification_unsignable: the payload is over its size' USING ERRCODE = 'LRV01';
  END IF;
  RETURN core;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION verification_payload_core(uuid) FROM PUBLIC;
--> statement-breakpoint
-- The claim a signing call holds: the job row, locked, claimed with this token on a live lease.
-- Org and verification come from the row, never from the caller.
CREATE FUNCTION verification_sign_claim(p_job uuid, p_claim uuid) RETURNS verification_sign_jobs
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.verification_sign_jobs%ROWTYPE;
BEGIN
  SELECT * INTO j FROM public.verification_sign_jobs WHERE id = p_job FOR UPDATE;
  IF NOT FOUND OR j.status <> 'claimed' OR j.claim_token IS DISTINCT FROM p_claim
     OR j.lease_until <= pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'job %: not a live signing claim', p_job USING ERRCODE = 'lock_not_available';
  END IF;
  RETURN j;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION verification_sign_claim(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
-- What the worker signs, for the holder of a live claim only. An erased org is refused (LRR02: the
-- worker ends the job without a signature).
CREATE FUNCTION verification_sign_input(p_job uuid, p_claim uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.verification_sign_jobs%ROWTYPE;
BEGIN
  j := public.verification_sign_claim(p_job, p_claim);
  IF EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = j.org_id) THEN
    RAISE EXCEPTION 'receipt_org_erased' USING ERRCODE = 'LRR02';
  END IF;
  RETURN public.verification_payload_core(j.verification_id);
END
$$;
--> statement-breakpoint
-- The only writer of verification_signatures. The bytes: ASCII, a JSON object with no duplicate
-- key, its own RFC 8785 form, a string iss, no number anywhere; the content (all but iss) equal to
-- the builder's now; the key active at the statement time with iss as its issuer. One signature per
-- key (a second call with the same key is LRR01). On success the job is done.
CREATE FUNCTION record_verification_signature(p_job uuid, p_claim uuid, p_payload bytea,
                                              p_payload_sha256 bytea, p_kid text, p_signature bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.verification_sign_jobs%ROWTYPE;
  k public.receipt_signing_keys%ROWTYPE;
  st timestamptz := pg_catalog.statement_timestamp();
  txt text;
  doc jsonb;
BEGIN
  j := public.verification_sign_claim(p_job, p_claim);
  IF EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = j.org_id) THEN
    RAISE EXCEPTION 'receipt_org_erased' USING ERRCODE = 'LRR02';
  END IF;
  IF p_payload IS NULL OR p_payload_sha256 IS DISTINCT FROM pg_catalog.sha256(p_payload)
     OR pg_catalog.length(p_signature) IS DISTINCT FROM 64 OR pg_catalog.length(p_payload) > 16384
     OR p_kid IS NULL THEN
    RAISE EXCEPTION 'record_verification_signature: malformed input' USING ERRCODE = 'check_violation';
  END IF;
  BEGIN
    txt := pg_catalog.convert_from(p_payload, 'UTF8');
    doc := txt::jsonb;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'record_verification_signature: malformed input' USING ERRCODE = 'check_violation';
  END;
  IF (pg_catalog.octet_length(txt) <> pg_catalog.char_length(txt) OR pg_catalog.jsonb_typeof(doc) <> 'object'
      OR NOT public.receipt_json_no_dup_keys(txt::json) OR txt <> public.receipt_jcs(doc)
      OR pg_catalog.jsonb_typeof(doc->'iss') <> 'string'
      OR pg_catalog.jsonb_path_exists(doc, 'strict $.**.type() ? (@ == "number")')) IS NOT FALSE THEN
    RAISE EXCEPTION 'record_verification_signature: malformed input' USING ERRCODE = 'check_violation';
  END IF;
  -- the key at the statement time; FOR SHARE: a revocation waits for a signer in flight
  SELECT * INTO k FROM public.receipt_signing_keys WHERE kid = p_kid FOR SHARE;
  IF NOT FOUND OR k.activated_at > st OR k.retired_at IS NOT NULL OR k.revoked_at IS NOT NULL
     OR doc->>'iss' IS DISTINCT FROM k.issuer THEN
    RAISE EXCEPTION 'receipt_key_unusable' USING ERRCODE = 'LRR04';
  END IF;
  IF (doc - 'iss') IS DISTINCT FROM public.verification_payload_core(j.verification_id) THEN
    RAISE EXCEPTION 'receipt_content_changed' USING ERRCODE = 'LRR03';
  END IF;
  IF EXISTS (SELECT 1 FROM public.verification_signatures s
              WHERE s.verification_id = j.verification_id AND s.kid = p_kid) THEN
    RAISE EXCEPTION 'receipt_already_signed' USING ERRCODE = 'LRR01';
  END IF;
  BEGIN
    INSERT INTO public.verification_signatures (id, org_id, verification_id, kid, payload, payload_sha256, signature)
      VALUES (pg_catalog.gen_random_uuid(), j.org_id, j.verification_id, p_kid, p_payload, p_payload_sha256,
              p_signature);
  EXCEPTION WHEN SQLSTATE 'LRE01' THEN
    RAISE EXCEPTION 'receipt_org_erased' USING ERRCODE = 'LRR02';
  END;
  UPDATE public.verification_sign_jobs x SET status = 'done', lease_until = NULL, claim_token = NULL
   WHERE x.id = j.id;
END
$$;
--> statement-breakpoint
-- The claim holder ends a job without a signature, only for a reason that holds now: the org is
-- erased (LRR02), a signature is stored (LRR01), or the verification is unsignable (LRV01). A job that
-- can still be signed is not ended (an error); a stale or foreign claim changes nothing (false).
CREATE FUNCTION end_verification_sign_job(p_job uuid, p_claim uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.verification_sign_jobs%ROWTYPE;
BEGIN
  SELECT * INTO j FROM public.verification_sign_jobs WHERE id = p_job FOR UPDATE;
  IF NOT FOUND OR j.status <> 'claimed' OR j.claim_token IS DISTINCT FROM p_claim
     OR j.lease_until <= pg_catalog.clock_timestamp() THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = j.org_id)
     AND NOT EXISTS (SELECT 1 FROM public.verification_signatures s WHERE s.verification_id = j.verification_id) THEN
    BEGIN
      PERFORM public.verification_payload_core(j.verification_id);
      RAISE EXCEPTION 'job %: still signable, not ended', p_job USING ERRCODE = 'check_violation';
    EXCEPTION WHEN SQLSTATE 'LRV01' THEN
      NULL;
    END;
  END IF;
  -- signed already: the job ended signed (done); else it ends without a signature (cancelled)
  UPDATE public.verification_sign_jobs x
     SET status = CASE WHEN EXISTS (SELECT 1 FROM public.verification_signatures s
                                     WHERE s.verification_id = j.verification_id)
                       THEN 'done' ELSE 'cancelled' END,
         lease_until = NULL, claim_token = NULL
   WHERE x.id = j.id;
  RETURN true;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION verification_sign_input(uuid, uuid),
  record_verification_signature(uuid, uuid, bytea, bytea, text, bytea),
  end_verification_sign_job(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION verification_sign_input(uuid, uuid),
  record_verification_signature(uuid, uuid, bytea, bytea, text, bytea),
  end_verification_sign_job(uuid, uuid) TO levyrail_worker;
