-- ADR-034 §3.3: the builder and the writer of a confirmation's signature, as a verification's: the worker
-- signs what confirmation_sign_input returned plus iss and hands the exact bytes to
-- record_confirmation_signature, which checks them against the same builder and stores them. The refusals
-- are the classes of ADR-018a §2.4: LRR01 receipt_already_signed, LRR02 receipt_org_erased, LRR03
-- receipt_content_changed, LRR04 receipt_key_unusable.
--
-- The payload of levyrail.confirmation.v1 without iss: exactly the other ten keys of §3.3, copied one by
-- one. No name, address, user, request or org id is among them, nor address_changed_since_confirmation.
CREATE FUNCTION confirmation_payload_core(p_confirmation uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  c public.receipt_confirmations%ROWTYPE;
BEGIN
  SELECT * INTO c FROM public.receipt_confirmations x WHERE x.id = p_confirmation;
  IF NOT FOUND OR c.receipt_payload_sha256 IS NULL THEN
    RAISE EXCEPTION 'confirmation_payload_core: no confirmation with its receipt hash'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN pg_catalog.jsonb_build_object(
    'schema', 'levyrail.confirmation.v1',
    'confirmation_id', c.id::text,
    'receipt_kind', CASE WHEN c.action_id IS NULL THEN 'verification' ELSE 'action' END,
    'receipt_id', coalesce(c.action_id, c.verification_id)::text,
    'receipt_version', c.receipt_version,
    'receipt_payload_sha256', pg_catalog.encode(c.receipt_payload_sha256, 'hex'),
    'as', c.party,
    'channel', CASE c.party WHEN 'agency' THEN 'session' WHEN 'client' THEN 'email_link' END,
    'withdraws', c.withdraws::text,
    'confirmed_at', public.receipt_time(c.confirmed_at));
END
$$;
--> statement-breakpoint
-- The claim a signing call holds, as verification_sign_claim.
CREATE FUNCTION confirmation_sign_claim(p_job uuid, p_claim uuid) RETURNS confirmation_sign_jobs
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.confirmation_sign_jobs%ROWTYPE;
BEGIN
  SELECT * INTO j FROM public.confirmation_sign_jobs WHERE id = p_job FOR UPDATE;
  IF NOT FOUND OR j.status <> 'claimed' OR j.claim_token IS DISTINCT FROM p_claim
     OR j.lease_until <= pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'job %: not a live signing claim', p_job USING ERRCODE = 'lock_not_available';
  END IF;
  RETURN j;
END
$$;
--> statement-breakpoint
-- What the worker signs, for the holder of a live claim only.
CREATE FUNCTION confirmation_sign_input(p_job uuid, p_claim uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.confirmation_sign_jobs%ROWTYPE;
BEGIN
  j := public.confirmation_sign_claim(p_job, p_claim);
  IF EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = j.org_id) THEN
    RAISE EXCEPTION 'receipt_org_erased' USING ERRCODE = 'LRR02';
  END IF;
  RETURN public.confirmation_payload_core(j.confirmation_id);
END
$$;
--> statement-breakpoint
-- The only writer of confirmation_signatures. The bytes: ASCII, a JSON object with no duplicate key, its
-- own RFC 8785 form, a string iss; the key active at the statement time with iss as its issuer; and byte for
-- byte the canonical form of the builder's content now, with that iss. One signature per key. On success the job is done.
CREATE FUNCTION record_confirmation_signature(p_job uuid, p_claim uuid, p_payload bytea,
                                              p_payload_sha256 bytea, p_kid text, p_signature bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.confirmation_sign_jobs%ROWTYPE;
  k public.receipt_signing_keys%ROWTYPE;
  st timestamptz := pg_catalog.statement_timestamp();
  txt text;
  doc jsonb;
BEGIN
  j := public.confirmation_sign_claim(p_job, p_claim);
  IF EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = j.org_id) THEN
    RAISE EXCEPTION 'receipt_org_erased' USING ERRCODE = 'LRR02';
  END IF;
  IF p_payload IS NULL OR p_payload_sha256 IS DISTINCT FROM pg_catalog.sha256(p_payload)
     OR pg_catalog.length(p_signature) IS DISTINCT FROM 64 OR pg_catalog.length(p_payload) > 16384
     OR p_kid IS NULL THEN
    RAISE EXCEPTION 'record_confirmation_signature: malformed input' USING ERRCODE = 'check_violation';
  END IF;
  BEGIN
    txt := pg_catalog.convert_from(p_payload, 'UTF8');
    doc := txt::jsonb;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'record_confirmation_signature: malformed input' USING ERRCODE = 'check_violation';
  END;
  IF (pg_catalog.octet_length(txt) <> pg_catalog.char_length(txt) OR pg_catalog.jsonb_typeof(doc) <> 'object'
      OR NOT public.receipt_json_no_dup_keys(txt::json) OR txt <> public.receipt_jcs(doc)
      OR pg_catalog.jsonb_typeof(doc->'iss') <> 'string') IS NOT FALSE THEN
    RAISE EXCEPTION 'record_confirmation_signature: malformed input' USING ERRCODE = 'check_violation';
  END IF;
  -- the key at the statement time; FOR SHARE: a revocation waits for a signer in flight
  SELECT * INTO k FROM public.receipt_signing_keys WHERE kid = p_kid FOR SHARE;
  IF NOT FOUND OR k.activated_at > st OR k.retired_at IS NOT NULL OR k.revoked_at IS NOT NULL
     OR doc->>'iss' IS DISTINCT FROM k.issuer THEN
    RAISE EXCEPTION 'receipt_key_unusable' USING ERRCODE = 'LRR04';
  END IF;
  -- the bytes, not the jsonb: jsonb reads receipt_version 1.0 as equal to 1, a verifier does not
  IF txt IS DISTINCT FROM public.receipt_jcs(public.confirmation_payload_core(j.confirmation_id)
                                             || pg_catalog.jsonb_build_object('iss', k.issuer)) THEN
    RAISE EXCEPTION 'receipt_content_changed' USING ERRCODE = 'LRR03';
  END IF;
  IF EXISTS (SELECT 1 FROM public.confirmation_signatures s
              WHERE s.confirmation_id = j.confirmation_id AND s.kid = p_kid) THEN
    RAISE EXCEPTION 'receipt_already_signed' USING ERRCODE = 'LRR01';
  END IF;
  BEGIN
    INSERT INTO public.confirmation_signatures (id, org_id, confirmation_id, kid, payload, payload_sha256, signature)
      VALUES (pg_catalog.gen_random_uuid(), j.org_id, j.confirmation_id, p_kid, p_payload, p_payload_sha256,
              p_signature);
  EXCEPTION WHEN SQLSTATE 'LRE01' THEN
    RAISE EXCEPTION 'receipt_org_erased' USING ERRCODE = 'LRR02';
  END;
  UPDATE public.confirmation_sign_jobs x SET status = 'done', lease_until = NULL, claim_token = NULL
   WHERE x.id = j.id;
END
$$;
--> statement-breakpoint
-- The claim holder ends a job without a signature, only when the org is erased or a signature is stored.
-- A job that can still be signed is not ended (an error); a stale claim changes nothing (false).
CREATE FUNCTION end_confirmation_sign_job(p_job uuid, p_claim uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.confirmation_sign_jobs%ROWTYPE;
BEGIN
  SELECT * INTO j FROM public.confirmation_sign_jobs WHERE id = p_job FOR UPDATE;
  IF NOT FOUND OR j.status <> 'claimed' OR j.claim_token IS DISTINCT FROM p_claim
     OR j.lease_until <= pg_catalog.clock_timestamp() THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = j.org_id)
     AND NOT EXISTS (SELECT 1 FROM public.confirmation_signatures s WHERE s.confirmation_id = j.confirmation_id) THEN
    RAISE EXCEPTION 'job %: still signable, not ended', p_job USING ERRCODE = 'check_violation';
  END IF;
  -- signed already: the job ended signed (done); else it ends without a signature (cancelled)
  UPDATE public.confirmation_sign_jobs x
     SET status = CASE WHEN EXISTS (SELECT 1 FROM public.confirmation_signatures s
                                     WHERE s.confirmation_id = j.confirmation_id)
                       THEN 'done' ELSE 'cancelled' END,
         lease_until = NULL, claim_token = NULL
   WHERE x.id = j.id;
  RETURN true;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION confirmation_payload_core(uuid), confirmation_sign_claim(uuid, uuid),
  confirmation_sign_input(uuid, uuid), record_confirmation_signature(uuid, uuid, bytea, bytea, text, bytea),
  end_confirmation_sign_job(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION confirmation_sign_input(uuid, uuid),
  record_confirmation_signature(uuid, uuid, bytea, bytea, text, bytea),
  end_confirmation_sign_job(uuid, uuid) TO levyrail_worker;
