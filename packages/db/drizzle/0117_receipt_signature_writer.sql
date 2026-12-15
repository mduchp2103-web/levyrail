-- ADR-018a PR 2b-ii (§2.4, §2.7, §2.8): the writer of receipt_signatures. The worker signs what
-- receipt_sign_input returned plus iss and receipt_version, and hands the exact bytes here; the
-- function checks them against the same builder under the action's locks and stores them.
-- Refusals: LRR01 receipt_already_signed, LRR02 receipt_org_erased, LRR03 receipt_content_changed,
-- LRR04 receipt_key_unusable, LRR05 receipt_drift; anything else is a plain error.
-- No duplicate key in any JSON object: each object's key count as json equals its count as jsonb.
CREATE FUNCTION receipt_json_no_dup_keys(p json) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  WITH RECURSIVE walk(v) AS (
    SELECT p
    UNION ALL
    SELECT c.v FROM walk w,
      LATERAL (SELECT e.value AS v FROM json_each(CASE WHEN json_typeof(w.v) = 'object' THEN w.v END) e
               UNION ALL
               SELECT a FROM json_array_elements(CASE WHEN json_typeof(w.v) = 'array' THEN w.v END) a) c
  )
  SELECT bool_and((SELECT count(*) FROM json_object_keys(w.v))
                  = (SELECT count(*) FROM jsonb_object_keys(w.v::jsonb)))
    FROM walk w WHERE json_typeof(w.v) = 'object'
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION receipt_json_no_dup_keys(json) FROM PUBLIC;
--> statement-breakpoint
-- RFC 8785 for the payload's closed shape (ASCII strings, null, booleans, integers): keys in byte
-- order, no space, and the string escapes JSON.stringify writes (to_json's: \" \\ \b \f \n \r \t,
-- other control characters as lower-case \u00xx). The writer stores only bytes equal to this form
-- of themselves, so a verifier never meets a stored payload it would call malformed, and another
-- key can always sign the same bytes (ADR-018 §6; Opus review of PR2b-ii, finding 5).
CREATE FUNCTION receipt_jcs(p jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  CASE pg_catalog.jsonb_typeof(p)
    WHEN 'object' THEN
      RETURN '{' || coalesce((SELECT pg_catalog.string_agg(pg_catalog.to_json(e.key)::text || ':'
                                                           || public.receipt_jcs(e.value), ','
                                                           ORDER BY e.key COLLATE "C")
                                FROM pg_catalog.jsonb_each(p) e), '') || '}';
    WHEN 'array' THEN
      RETURN '[' || coalesce((SELECT pg_catalog.string_agg(public.receipt_jcs(x.value), ',' ORDER BY x.n)
                                FROM pg_catalog.jsonb_array_elements(p) WITH ORDINALITY x(value, n)), '')
                 || ']';
    ELSE
      RETURN p::text;
  END CASE;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION receipt_jcs(jsonb) FROM PUBLIC;
--> statement-breakpoint
-- ADR-018a §2.4: the only writer of receipt_signatures, steps 1–7. `p_now` is used only for the
-- job claim; every other time is statement_timestamp(), so no signature is backdated into a key's
-- active period.
CREATE FUNCTION record_receipt_signature(p_job uuid, p_claim uuid, p_payload bytea, p_payload_sha256 bytea,
                                         p_kid text, p_signature bytea, p_now timestamptz)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.jobs%ROWTYPE;
  k public.receipt_signing_keys%ROWTYPE;
  st timestamptz := pg_catalog.statement_timestamp();
  txt text;
  doc jsonb;
  content jsonb;
  latest_content jsonb;
  sb boolean;
  es text;
  v integer;
  latest integer;
  latest_payload bytea;
  latest_seq integer;
  latest_reports integer;
  cur_seq integer;
  cur_reports integer;
BEGIN
  -- Steps 5–7 read the action's rows after taking the locks: only a READ COMMITTED statement sees
  -- what committed before the lock was granted (C4 S1 on #1429).
  IF pg_catalog.current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION 'record_receipt_signature: call it in a READ COMMITTED transaction'
      USING ERRCODE = 'feature_not_supported';
  END IF;
  -- 1. the claim; org and action from the job row, never from the caller
  SELECT * INTO j FROM public.jobs WHERE id = p_job AND app_org_visible(org_id);
  IF NOT FOUND OR j.kind NOT IN ('receipt_sign', 'receipt_resign') THEN
    RAISE EXCEPTION 'record_receipt_signature: not a signing job' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM public.assert_job_claim(p_job, p_claim, j.kind, j.action_id, j.org_id, p_now);
  -- 2. both locks of the action's writers
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(j.action_id::text, 0));
  SELECT a.sandbox, a.execution_status INTO sb, es
    FROM public.actions a WHERE a.id = j.action_id AND a.org_id = j.org_id FOR UPDATE;
  -- as receipt_sign_input: an erased org first (LRR02, the job ends as done); no job is ever queued
  -- for a sandbox or open action, refused here too (defence in depth)
  IF EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = j.org_id) THEN
    RAISE EXCEPTION 'receipt_org_erased' USING ERRCODE = 'LRR02';
  END IF;
  IF sb IS NOT FALSE THEN -- not found, or a sandbox action
    RAISE EXCEPTION 'record_receipt_signature: this action is not signed' USING ERRCODE = 'check_violation';
  END IF;
  IF es NOT IN ('SUCCEEDED', 'FAILED', 'UNKNOWN') THEN
    RAISE EXCEPTION 'record_receipt_signature: the execution is not closed' USING ERRCODE = 'check_violation';
  END IF;
  -- 3. bytes
  IF p_payload IS NULL OR p_payload_sha256 IS DISTINCT FROM pg_catalog.sha256(p_payload)
     OR pg_catalog.length(p_signature) IS DISTINCT FROM 64 OR pg_catalog.length(p_payload) > 16384 THEN
    RAISE EXCEPTION 'record_receipt_signature: malformed input' USING ERRCODE = 'check_violation';
  END IF;
  BEGIN
    txt := pg_catalog.convert_from(p_payload, 'UTF8');
    doc := txt::jsonb;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'record_receipt_signature: malformed input' USING ERRCODE = 'check_violation';
  END;
  -- ASCII only (ADR-018 §2), an object, no duplicate key that a verifier could read otherwise, the
  -- JCS form of itself, a string iss and the one number: receipt_version as plain digits (jsonb
  -- would read 1e0 as 1). NULL anywhere is a refusal (IS NOT FALSE), never a pass.
  IF (pg_catalog.octet_length(txt) <> pg_catalog.char_length(txt) OR jsonb_typeof(doc) <> 'object'
      OR NOT public.receipt_json_no_dup_keys(txt::json) OR txt <> public.receipt_jcs(doc)
      OR jsonb_typeof(doc->'iss') <> 'string' OR p_kid IS NULL
      OR jsonb_typeof(doc->'receipt_version') <> 'number'
      OR (doc->>'receipt_version') !~ '^[1-9][0-9]{0,8}$'
      OR txt !~ ('"receipt_version":' || (doc->>'receipt_version') || '[,}]')) IS NOT FALSE THEN
    RAISE EXCEPTION 'record_receipt_signature: malformed input' USING ERRCODE = 'check_violation';
  END IF;
  -- 4. the key at the statement time; iss is the key's issuer. FOR SHARE: a revocation waits for a
  -- signer in flight, and a signer after it sees the revocation (no row signed by a key revoked
  -- before the signer committed, so the re-sign function never misses one).
  SELECT * INTO k FROM public.receipt_signing_keys WHERE kid = p_kid FOR SHARE;
  IF NOT FOUND OR k.activated_at > st OR k.retired_at IS NOT NULL OR k.revoked_at IS NOT NULL
     OR doc->>'iss' IS DISTINCT FROM k.issuer THEN
    RAISE EXCEPTION 'receipt_key_unusable' USING ERRCODE = 'LRR04';
  END IF;
  -- 5. what was signed: the shared builder's content, read after the locks
  content := doc - 'iss' - 'receipt_version';
  IF content IS DISTINCT FROM public.receipt_payload_core(j.action_id) THEN
    RAISE EXCEPTION 'receipt_content_changed' USING ERRCODE = 'LRR03';
  END IF;
  -- 6. the version (checked as plain digits in step 3)
  v := (doc->>'receipt_version')::integer;
  SELECT s.receipt_version, s.payload, s.basis_event_seq, s.basis_report_count
    INTO latest, latest_payload, latest_seq, latest_reports
    FROM public.receipt_signatures s WHERE s.action_id = j.action_id
   ORDER BY s.receipt_version DESC, s.signed_at DESC LIMIT 1;
  latest := coalesce(latest, 0);
  latest_content := pg_catalog.convert_from(latest_payload, 'UTF8')::jsonb - 'iss' - 'receipt_version';
  SELECT coalesce(max(e.seq), 0) INTO cur_seq FROM public.action_events e WHERE e.action_id = j.action_id;
  SELECT count(*) INTO cur_reports FROM public.execution_reports r WHERE r.action_id = j.action_id;
  IF v = latest AND EXISTS (SELECT 1 FROM public.receipt_signatures s
              WHERE s.action_id = j.action_id AND s.receipt_version = v AND s.kid = p_kid AND s.payload = p_payload) THEN
    RAISE EXCEPTION 'receipt_already_signed' USING ERRCODE = 'LRR01';
  ELSIF v = latest AND p_payload = latest_payload
        AND NOT EXISTS (SELECT 1 FROM public.receipt_signatures s
                         WHERE s.action_id = j.action_id AND s.receipt_version = v AND s.kid = p_kid) THEN
    NULL; -- same version, another key
  ELSIF j.kind = 'receipt_sign' AND v = latest + 1
        AND (latest = 0 OR (content IS DISTINCT FROM latest_content
                            AND (cur_seq, cur_reports) > (latest_seq, latest_reports))) THEN
    NULL; -- new version: new content with a newer basis
  ELSIF latest > 0 AND v IN (latest, latest + 1) AND content IS DISTINCT FROM latest_content
        AND (j.kind = 'receipt_resign' OR (cur_seq, cur_reports) <= (latest_seq, latest_reports)) THEN
    RAISE EXCEPTION 'receipt_drift' USING ERRCODE = 'LRR05';
  ELSE
    RAISE EXCEPTION 'record_receipt_signature: version out of order' USING ERRCODE = 'check_violation';
  END IF;
  -- 7. erased? then insert and end the job
  IF EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = j.org_id) THEN
    RAISE EXCEPTION 'receipt_org_erased' USING ERRCODE = 'LRR02';
  END IF;
  BEGIN
    INSERT INTO public.receipt_signatures (id, org_id, action_id, receipt_version, kid, payload, payload_sha256,
                                           signature, basis_event_seq, basis_report_count)
      VALUES (gen_random_uuid(), j.org_id, j.action_id, v, p_kid, p_payload, p_payload_sha256,
              p_signature, cur_seq, cur_reports);
  EXCEPTION WHEN SQLSTATE 'LRE01' THEN
    RAISE EXCEPTION 'receipt_org_erased' USING ERRCODE = 'LRR02';
  END;
  IF public.finish_job(p_job, 'done', p_claim) IS NOT TRUE THEN
    RAISE EXCEPTION 'job %: not a live signing claim', p_job USING ERRCODE = 'lock_not_available';
  END IF;
  RETURN v;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION record_receipt_signature(uuid, uuid, bytea, bytea, text, bytea, timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION record_receipt_signature(uuid, uuid, bytea, bytea, text, bytea, timestamptz) TO levyrail_worker;
