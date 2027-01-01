-- ADR-018a §2.5, §2.7 (A14-1): re-signing after a revocation covers verification receipts, as
-- 0118 covers action receipts. Two changes, both on the verification signing of 0162/0163:
--
-- 1. queue_verification_resign(p_limit): the twin of queue_receipt_resign (0118), with its rules.
--    Run by the ops script as the table owner, in its own READ COMMITTED transaction after
--    revoke_receipt_signing_key has committed; no runtime role may execute it. It queues one
--    verification_sign_jobs row for each verification that has signatures, none of them by a key
--    that is not revoked, in an org that is not erased. A verification that was never signed is not
--    touched (no back-signing). The writer reads the key FOR SHARE (0163), so once a revocation has
--    committed the set it selects cannot grow. It skips a verification with an open job (that job
--    covers it; the one-open index holds it too) and one whose job was created after the latest
--    revocation of its keys and has ended cancelled: that job ended without a usable signature,
--    and queueing it again would repeat it, so repeated calls converge. A job that ended done is no
--    reason to skip, whenever it was created: it had a usable signature when it ended. revoked_at
--    is the revocation's statement time, taken before it waits for the key row (0190), so a first
--    sign job created after it can still have signed with that key while the revocation waited. Batches in verification id order; the ops
--    script calls it until it returns fewer than p_limit. SECURITY INVOKER on purpose:
--    verification_sign_jobs_guard lets only the table owner insert, so any other caller is refused.
--
-- 2. "Signed" means signed by a key that is not revoked, in the job's guard and in
--    end_verification_sign_job: a verification whose signatures are all by revoked keys is still
--    signable under the active key. A job is done only once its verification holds a signature by
--    a key that is not revoked; the writer stores one and marks the job done in one transaction,
--    its key held FOR SHARE, so a revocation cannot fall between the two.
--
-- 3. record_verification_signature (0163) compared only the content without iss, so a re-sign under
--    a key of another issuer would store other bytes for the same verification. ADR-018a §2.7: an
--    issuer change cannot re-sign; a re-sign stores the same bytes. The writer now refuses a payload
--    other than one already stored for the verification (check_violation, as 0117 refuses it for
--    actions); the job stays claimed and is retried until a key of the stored issuer is active.
--
-- The verification's public page (0185) serves the newest signature by a key that is not revoked,
-- so a re-signed verification reads again under the same public id (ADR-032 §3.6a).
-- Is the verification signed by a key that is not revoked? Internal: no role may call it.
CREATE FUNCTION verification_signed_usable(p_verification uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (SELECT 1
                   FROM public.verification_signatures s
                   JOIN public.receipt_signing_keys k ON k.kid = s.kid
                  WHERE s.verification_id = p_verification AND k.revoked_at IS NULL);
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION verification_signed_usable(uuid) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION queue_verification_resign(p_limit integer DEFAULT 500) RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  ids uuid[];
  n integer;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION 'queue_verification_resign: call it in a READ COMMITTED transaction'
      USING ERRCODE = 'feature_not_supported';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 10000 THEN
    RAISE EXCEPTION 'queue_verification_resign: limit must be 1 to 10000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT coalesce(pg_catalog.array_agg(b.verification_id ORDER BY b.verification_id), '{}') INTO ids
    FROM (SELECT c.verification_id
            FROM (SELECT DISTINCT s.verification_id, s.org_id
                    FROM public.receipt_signing_keys k
                    JOIN public.verification_signatures s ON s.kid = k.kid
                   WHERE k.revoked_at IS NOT NULL) c
           WHERE NOT public.verification_signed_usable(c.verification_id)
             AND NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = c.org_id)
             AND NOT EXISTS (SELECT 1 FROM public.verification_sign_jobs q
                              WHERE q.verification_id = c.verification_id
                                AND (q.status IN ('queued', 'claimed')
                                     OR (q.status = 'cancelled'
                                         AND q.created_at >= (SELECT max(k3.revoked_at)
                                                           FROM public.verification_signatures s3
                                                           JOIN public.receipt_signing_keys k3
                                                             ON k3.kid = s3.kid
                                                          WHERE s3.verification_id = c.verification_id))))
           ORDER BY c.verification_id
           LIMIT p_limit) b;
  IF pg_catalog.cardinality(ids) = 0 THEN
    RETURN 0;
  END IF;
  PERFORM 1 FROM public.verifications v WHERE v.id = ANY (ids) ORDER BY v.id FOR KEY SHARE;
  INSERT INTO public.verification_sign_jobs (id, org_id, verification_id, run_after)
    SELECT pg_catalog.gen_random_uuid(), v.org_id, v.id, pg_catalog.clock_timestamp()
      FROM public.verifications v
     WHERE v.id = ANY (ids)
    ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION queue_verification_resign(integer) FROM PUBLIC;
--> statement-breakpoint
-- 0162's guard, with "done means signed" now meaning a signature by a key that is not revoked.
CREATE OR REPLACE FUNCTION verification_sign_jobs_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'verification_sign_jobs: a job is never deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT public.verification_writer_is_owner('public.verification_sign_jobs'::regclass) THEN
    RAISE EXCEPTION 'verification_sign_jobs: written by the database only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'queued' OR NEW.claims <> 0 OR NEW.lapses <> 0 THEN
      RAISE EXCEPTION 'verification_sign_jobs: a new job is queued and unclaimed' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.verifications v
                    WHERE v.id = NEW.verification_id AND v.state = 'done') THEN
      RAISE EXCEPTION 'verification_sign_jobs: only a decided verification is signed'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.created_at := pg_catalog.clock_timestamp();
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.org_id, NEW.verification_id, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.org_id, OLD.verification_id, OLD.created_at) THEN
    RAISE EXCEPTION 'verification_sign_jobs: a job keeps its verification' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status IN ('done', 'cancelled') THEN
    RAISE EXCEPTION 'verification_sign_jobs: a finished job is final' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT (
       (NEW.status = 'claimed' AND NEW.claims = OLD.claims + 1
          -- a claim of a lapsed lease counts one lapse; a claim of a queued job none
          AND NEW.lapses = OLD.lapses + CASE WHEN OLD.status = 'claimed' THEN 1 ELSE 0 END
          AND (OLD.status = 'queued' OR (OLD.status = 'claimed' AND OLD.lease_until <= pg_catalog.clock_timestamp()))
          AND NEW.claim_token IS DISTINCT FROM OLD.claim_token AND NEW.lease_until > pg_catalog.clock_timestamp())
    OR (NEW.status IN ('queued', 'done', 'cancelled') AND OLD.status = 'claimed' AND NEW.claims = OLD.claims
        AND NEW.lapses = OLD.lapses + CASE WHEN NEW.status = 'cancelled' AND OLD.lease_until <= pg_catalog.clock_timestamp()
                                           THEN 1 ELSE 0 END)
    OR (NEW.status = 'cancelled' AND OLD.status = 'queued' AND NEW.claims = OLD.claims AND NEW.lapses = OLD.lapses)) THEN
    RAISE EXCEPTION 'verification_sign_jobs: not a step of the claim cycle' USING ERRCODE = 'check_violation';
  END IF;
  -- done means signed by a key that is not revoked: a job ends without one only as cancelled
  IF NEW.status = 'done' AND NOT public.verification_signed_usable(NEW.verification_id) THEN
    RAISE EXCEPTION 'verification_sign_jobs: a job is done only once its verification is signed'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- 0163's end, with "signed already" meaning the same.
CREATE OR REPLACE FUNCTION end_verification_sign_job(p_job uuid, p_claim uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.verification_sign_jobs%ROWTYPE;
  signed boolean;
BEGIN
  SELECT * INTO j FROM public.verification_sign_jobs WHERE id = p_job FOR UPDATE;
  IF NOT FOUND OR j.status <> 'claimed' OR j.claim_token IS DISTINCT FROM p_claim
     OR j.lease_until <= pg_catalog.clock_timestamp() THEN
    RETURN false;
  END IF;
  -- signed means by a key that is not revoked: a verification holding only revoked signatures is
  -- still signable under the active key
  signed := public.verification_signed_usable(j.verification_id);
  IF NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = j.org_id)
     AND NOT signed THEN
    BEGIN
      PERFORM public.verification_payload_core(j.verification_id);
      RAISE EXCEPTION 'job %: still signable, not ended', p_job USING ERRCODE = 'check_violation';
    EXCEPTION WHEN SQLSTATE 'LRV01' THEN
      NULL;
    END;
  END IF;
  -- signed already: the job ended signed (done); else it ends without a signature (cancelled)
  UPDATE public.verification_sign_jobs x
     SET status = CASE WHEN signed THEN 'done' ELSE 'cancelled' END,
         lease_until = NULL, claim_token = NULL
   WHERE x.id = j.id;
  RETURN true;
END
$$;
--> statement-breakpoint
-- 0163's writer, refusing a payload other than the one stored (§2.7: an issuer change cannot re-sign).
CREATE OR REPLACE FUNCTION record_verification_signature(p_job uuid, p_claim uuid, p_payload bytea,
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
  -- a re-sign stores the same bytes (ADR-018a §2.7): a payload other than one already stored for
  -- this verification (another iss, the content being equal) is refused, as the action writer
  -- refuses it (0117), and nothing is stored
  IF EXISTS (SELECT 1 FROM public.verification_signatures s
              WHERE s.verification_id = j.verification_id AND s.payload_sha256 <> p_payload_sha256) THEN
    RAISE EXCEPTION 'record_verification_signature: another payload is stored for this verification'
      USING ERRCODE = 'check_violation';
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
