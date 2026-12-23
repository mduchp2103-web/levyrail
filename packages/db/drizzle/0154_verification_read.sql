ALTER TABLE "verifications" ADD COLUMN "object_key" text;--> statement-breakpoint
CREATE INDEX "verifications_duplicate_idx" ON "verifications" USING btree ("org_id","provider","object_key","decided_at") WHERE "verifications"."verdict" = 'VERIFIED';--> statement-breakpoint
ALTER TABLE "verifications" ADD CONSTRAINT "verifications_object_key" CHECK ("verifications"."object_key" IS NULL OR ("verifications"."object_key" ~ '^[!-~]+$' AND octet_length("verifications"."object_key") <= 512));--> statement-breakpoint
-- Hand-written from here. ADR-032 §3.3–§3.5 and §3.9, the db functions, part 2: the read's record.
-- * object_key is written once, with the verdict (reading → done), and never after; a new row has
--   none. It is the provider's object id, not the caller's content: the erasure keeps it, as
--   object_id.
-- * record_verification_read (the worker, the live claim of the job, ADR-001a): the job's checks,
--   then the verdict, its `verify_only.completed` event (ids and codes only) and the job done, in
--   one transaction (rule 3); the payload is cleared with the verdict (§3.5).
--   - The verdict, code and failed check follow the closed table of §3.3 as the contract states it
--     (#1862, VerificationV1): VERIFIED has no code and names how it matched; MISMATCH, NOT_FOUND and
--     PENDING take a code of their row; UNVERIFIABLE names one; `failed` equals the code, on a
--     MISMATCH (a failed check of this job with that code) or an object_older_than_token only.
--   - Rule 6: VERIFIED needs at least one read of this job, every one `pass` with evidence, and the
--     payload it was judged against (an erased payload is never a pass, §3.5 payload_gone).
--   - Full's PENDING (§3.3): the state stays `reading`, and a new job reads again after 2, 5 and
--     15 minutes; a fourth PENDING is the verdict UNVERIFIABLE with the read's code.
--   - Duplicates (§3.4): a VERIFIED verdict names the earliest VERIFIED verification of the same
--     org, provider, account and object key within 30 days, outside its own re-check chain, that
--     the caller could read (an agent: its own agent's only).
--   A claim that is not live raises lock_not_available and writes nothing (fencing).
CREATE FUNCTION verifications_object_key_once() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.object_key IS NOT NULL THEN
      RAISE EXCEPTION 'verifications: the object key is written with the verdict' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.object_key IS DISTINCT FROM OLD.object_key
        AND NOT (OLD.state = 'reading' AND NEW.state = 'done' AND OLD.object_key IS NULL) THEN
    RAISE EXCEPTION 'verifications: the object key is written once, with the verdict'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER verifications_1_object_key BEFORE INSERT OR UPDATE ON "verifications"
  FOR EACH ROW EXECUTE FUNCTION verifications_object_key_once();
--> statement-breakpoint
REVOKE ALL ON FUNCTION verifications_object_key_once() FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION record_verification_read(p_job uuid, p_claim uuid, p_checks jsonb, p_verdict text,
  p_code text, p_failed text, p_matched_by text, p_object_key text)
RETURNS TABLE (outcome text, duplicate_of uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.verification_jobs%ROWTYPE;
  v public.verifications%ROWTYPE;
  c jsonb;
  now_ timestamptz := pg_catalog.clock_timestamp();
  reads integer;
  dup uuid;
  verdict_ text := p_verdict;
  failed_ok boolean := p_verdict = 'MISMATCH' OR coalesce(p_code = 'object_older_than_token', false);
BEGIN
  SELECT * INTO j FROM public.verification_jobs x WHERE x.id = p_job FOR UPDATE;
  IF NOT FOUND OR p_claim IS NULL OR j.status <> 'claimed' OR j.claim_token IS DISTINCT FROM p_claim
     OR j.lease_until <= now_ THEN
    RAISE EXCEPTION 'verification job %: not a live claim for this token', p_job
      USING ERRCODE = 'lock_not_available';
  END IF;
  SELECT * INTO v FROM public.verifications y WHERE y.id = j.verification_id FOR UPDATE;
  IF v.state <> 'reading' THEN
    RAISE EXCEPTION 'verification %: the verdict is already written', v.id USING ERRCODE = 'restrict_violation';
  END IF;
  -- the closed table of §3.3 (#1862); a NULL anywhere is a refusal, never a pass
  IF coalesce(p_verdict NOT IN ('VERIFIED', 'MISMATCH', 'NOT_FOUND', 'PENDING', 'UNVERIFIABLE')
       OR (p_verdict = 'VERIFIED') <> (p_code IS NULL)
       OR (p_verdict = 'VERIFIED' AND p_matched_by IS NULL)
       OR (p_verdict = 'MISMATCH' AND p_code NOT IN ('title', 'status', 'text', 'properties', 'wrong_parent', 'author', 'amount', 'currency'))
       OR (p_verdict = 'NOT_FOUND' AND p_code NOT IN ('item_not_found', 'page_not_found', 'reported_not_in_channel', 'reported_not_in_payment'))
       OR (p_verdict = 'PENDING' AND p_code NOT IN ('pending', 'not_published', 'provider_unavailable'))
       OR (failed_ok AND p_failed IS DISTINCT FROM p_code) OR (NOT failed_ok AND p_failed IS NOT NULL), true) THEN
    RAISE EXCEPTION 'record_verification_read: verdict % with code % is not in the table of §3.3', p_verdict, p_code
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_checks IS NULL OR pg_catalog.jsonb_typeof(p_checks) <> 'array'
     OR pg_catalog.jsonb_array_length(p_checks) > 32 THEN
    RAISE EXCEPTION 'record_verification_read: checks are an array of at most 32' USING ERRCODE = 'check_violation';
  END IF;
  FOR c IN SELECT * FROM pg_catalog.jsonb_array_elements(p_checks) LOOP
    INSERT INTO public.verification_checks (id, org_id, verification_id, job_id, "check", result, code,
        evidence, checked_at, recorded_at)
      VALUES (pg_catalog.gen_random_uuid(), v.org_id, v.id, j.id, c ->> 'check', c ->> 'result',
        c ->> 'code', c -> 'evidence', (c ->> 'checked_at')::timestamptz, now_);
  END LOOP;
  -- Rule 6: a pass needs stored reads of this job, every one a pass with evidence, judged against
  -- the payload (an erased one is never a pass, §3.5).
  IF verdict_ = 'VERIFIED' AND NOT (
       EXISTS (SELECT 1 FROM public.verification_checks k WHERE k.job_id = j.id)
       AND NOT EXISTS (SELECT 1 FROM public.verification_checks k WHERE k.job_id = j.id
                        AND (k.result <> 'pass' OR k.evidence = '{}'::jsonb))
       AND v.payload IS NOT NULL AND v.payload <> '{"erased":true}'::jsonb) THEN
    RAISE EXCEPTION 'record_verification_read: VERIFIED needs reads of this job that all passed'
      USING ERRCODE = 'check_violation';
  END IF;
  -- a MISMATCH names a failed check of this job
  IF verdict_ = 'MISMATCH' AND NOT EXISTS (SELECT 1 FROM public.verification_checks k
       WHERE k.job_id = j.id AND k.result = 'fail' AND k.code = p_code) THEN
    RAISE EXCEPTION 'record_verification_read: MISMATCH needs a failed check of this job with its code'
      USING ERRCODE = 'check_violation';
  END IF;
  UPDATE public.verification_jobs x SET status = 'done', lease_until = NULL, claim_token = NULL
   WHERE x.id = j.id;
  IF verdict_ = 'PENDING' AND v.tier = 'full' THEN
    SELECT count(*)::int INTO reads FROM public.verification_jobs x WHERE x.verification_id = v.id;
    IF reads <= 3 THEN
      INSERT INTO public.verification_jobs (id, org_id, verification_id, status, run_after, claims, created_at)
        VALUES (pg_catalog.gen_random_uuid(), v.org_id, v.id, 'queued',
                now_ + (ARRAY[interval '2 minutes', interval '5 minutes', interval '15 minutes'])[reads], 0, now_);
      outcome := 'reread'; duplicate_of := NULL;
      RETURN NEXT;
      RETURN;
    END IF;
    verdict_ := 'UNVERIFIABLE';
  END IF;
  IF verdict_ = 'VERIFIED' AND p_object_key IS NOT NULL THEN
    -- one decision at a time per object (§3.4): a concurrent VERIFIED of it waits, then sees this one
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
      'verification_object:' || v.org_id::text || ':' || v.provider || ':' || p_object_key, 0));
    SELECT d.id INTO dup FROM public.verifications d
     WHERE d.org_id = v.org_id AND d.provider = v.provider AND d.object_key = p_object_key
       AND d.account_id IS NOT DISTINCT FROM v.account_id
       AND d.verdict = 'VERIFIED' AND d.decided_at >= now_ - interval '30 days'
       AND coalesce(d.rechecks_of, d.id) <> coalesce(v.rechecks_of, v.id)
       AND (v.agent_id IS NULL OR d.agent_id = v.agent_id)
     ORDER BY d.decided_at, d.id
     LIMIT 1;
  END IF;
  UPDATE public.verifications y
     SET state = 'done', verdict = verdict_, code = p_code,
         failed = p_failed,
         matched_by = p_matched_by, object_key = p_object_key, duplicate_of = dup, payload = NULL
   WHERE y.id = v.id;
  INSERT INTO public.verification_events (id, org_id, verification_id, type, data, occurred_at)
    VALUES (pg_catalog.gen_random_uuid(), v.org_id, v.id, 'verify_only.completed',
            pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
              'verdict', verdict_, 'code', p_code, 'duplicate_of', dup)), now_);
  outcome := 'done'; duplicate_of := dup;
  RETURN NEXT;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION record_verification_read(uuid, uuid, jsonb, text, text, text, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION record_verification_read(uuid, uuid, jsonb, text, text, text, text, text) TO levyrail_worker;
