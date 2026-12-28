CREATE TABLE "public_check_refused_hosts" (
	"host" text PRIMARY KEY NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "public_check_refused_hosts_form" CHECK ("public_check_refused_hosts"."host" ~ '^([a-z0-9]([a-z0-9-]*[a-z0-9])?[.])+[a-z0-9]([a-z0-9-]*[a-z0-9])?$' AND "public_check_refused_hosts"."host" !~ '^www[.]' AND octet_length("public_check_refused_hosts"."host") <= 253)
);
--> statement-breakpoint
ALTER TABLE "verifications" ADD COLUMN "public_check_id" text;--> statement-breakpoint
ALTER TABLE "verifications" ADD COLUMN "public_check_url" text;--> statement-breakpoint
ALTER TABLE "verifications" ADD COLUMN "check_secret_sha256" text;--> statement-breakpoint
CREATE INDEX "verifications_public_check_url_idx" ON "verifications" USING btree ("created_at") WHERE "verifications"."public_check_url" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "verifications" ADD CONSTRAINT "verifications_public_check_id_unique" UNIQUE("public_check_id");--> statement-breakpoint
ALTER TABLE "verifications" ADD CONSTRAINT "verifications_public_check" CHECK (("verifications"."type" = 'web.page_contains') = ("verifications"."org_id" = '00000000-0000-4000-8000-000000000038'::uuid)
        AND ("verifications"."type" = 'web.page_contains') = ("verifications"."public_check_id" IS NOT NULL)
        AND ("verifications"."type" = 'web.page_contains') = ("verifications"."check_secret_sha256" IS NOT NULL)
        AND ("verifications"."type" = 'web.page_contains' OR "verifications"."public_check_url" IS NULL)
        AND ("verifications"."public_check_id" IS NULL OR "verifications"."public_check_id" ~ '^[A-Za-z0-9_-]{21}[AQgw]$')
        AND ("verifications"."check_secret_sha256" IS NULL OR "verifications"."check_secret_sha256" ~ '^[0-9a-f]{64}$')
        AND ("verifications"."public_check_url" IS NULL OR ("verifications"."public_check_url" ~ '^https://([a-z0-9]([a-z0-9-]*[a-z0-9])?[.])+[a-z]([a-z0-9-]*[a-z0-9])?(/[!-~]*)?$' AND octet_length("verifications"."public_check_url") <= 2048)));
--> statement-breakpoint
-- Hand-written from here. ADR-038: checks of a public page without an account.
-- * One organization holds every such check, with one user, the system actor. It has no person, key
--   or session, so nobody signs in to it and no request can name it (hard rule 2). `internal` keeps it
--   out of the public numbers. The first check makes both (create_public_check), so a deployment that
--   never turns the feature on has neither. verifications_public_check (above) ties the type to this organization
--   both ways: no other org has such a row, and this one has no other.
-- * The address stays 90 days, or until the asker withdraws the check or its host is refused; then it
--   only becomes null. The public id and the hash of the asker's secret never change.
-- * public_check_refused_hosts: no tenant data. Only the owner reads and writes it.
-- * Seven functions are replaced, each with its last body and one change for this type:
--   verification_payload_core (0163), verification_publishable and stamp_verification_publication
--   (0185), claim_verification_job (0153), record_verification_read (0154), evidence_pack_signable
--   (0177), rate_limit_hit (0035). Owner and grants stay.
REVOKE ALL ON "public_check_refused_hosts" FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "public_check_refused_hosts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Whether the owner of the host, or of a name above it, asked not to be read.
CREATE FUNCTION public_check_host_refused(p_host text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.public_check_refused_hosts r
                  WHERE p_host = r.host OR pg_catalog.right(p_host, pg_catalog.length(r.host) + 1) = '.' || r.host);
$$;
--> statement-breakpoint
CREATE FUNCTION public_check_host(p_url text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT pg_catalog.substring(p_url, '^https://([^/]+)');
$$;
--> statement-breakpoint
-- Whether a check can still have a page: its 90 days are not over (ADR-038 §2.6), its address is
-- there, and its host is not refused. Never null.
CREATE FUNCTION public_check_stands(p_url text, p_created_at timestamptz) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT coalesce(p_url IS NOT NULL AND p_created_at > pg_catalog.statement_timestamp() - interval '90 days'
                  AND NOT public.public_check_host_refused(public.public_check_host(p_url)), false);
$$;
--> statement-breakpoint
CREATE FUNCTION verifications_public_check_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.type = 'web.page_contains'
       AND (NEW.public_check_url IS NULL OR NEW.rechecks_of IS NOT NULL OR NEW.tier <> 'lite' OR NEW.provider <> 'web'
            OR num_nonnulls(NEW.object_id, NEW.account_id, NEW.external, NEW.api_key_id) > 0) THEN
      RAISE EXCEPTION 'verifications: a check of a public page has an address, and no object, account, key or external id'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.public_check_id, NEW.check_secret_sha256) IS DISTINCT FROM (OLD.public_check_id, OLD.check_secret_sha256)
     OR (NEW.public_check_url IS DISTINCT FROM OLD.public_check_url
         AND (NEW.public_check_url IS NOT NULL
              OR (OLD.created_at > pg_catalog.clock_timestamp() - interval '90 days'
                  AND public.public_check_withdrawn(OLD.id) IS NOT TRUE
                  AND NOT public.public_check_host_refused(public.public_check_host(OLD.public_check_url))))) THEN
    RAISE EXCEPTION 'verifications: a check keeps its id and secret, and its address for 90 days, until withdrawn or its host refused'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER verifications_2_public_check BEFORE INSERT OR UPDATE ON "verifications"
  FOR EACH ROW EXECUTE FUNCTION verifications_public_check_guard();
--> statement-breakpoint
-- The helpers read a table no runtime role may read: only owner functions call them.
REVOKE ALL ON FUNCTION public_check_host_refused(text), public_check_host(text),
  public_check_stands(text, timestamptz), verifications_public_check_guard() FROM PUBLIC;
--> statement-breakpoint
-- 0163's body; new: the object of a check of a public page.
CREATE OR REPLACE FUNCTION verification_payload_core(p_verification uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v public.verifications%ROWTYPE;
  checks jsonb;
  core jsonb;
  object text;
BEGIN
  SELECT * INTO v FROM public.verifications WHERE id = p_verification;
  IF NOT FOUND OR v.state <> 'done' OR v.verdict IS NULL THEN
    RAISE EXCEPTION 'verification_payload_core: only a decided verification is signed'
      USING ERRCODE = 'check_violation';
  END IF;
  -- a check of a public page (ADR-038 §2.5): the object is the address as asked. Once that is cleared,
  -- the hash would bind another thing, so nothing more is signed.
  IF v.type = 'web.page_contains' THEN
    IF v.public_check_url IS NULL THEN
      RAISE EXCEPTION 'verification_unsignable: the address of the check is cleared' USING ERRCODE = 'LRV01';
    END IF;
    object := v.public_check_url;
  ELSE
    object := coalesce(v.object_key, v.object_id);
  END IF;
  -- with no object (neither read nor named) object_sha256 binds nothing: never for a verdict that
  -- claims an object was checked (VERIFIED, MISMATCH)
  IF object IS NULL AND v.verdict IN ('VERIFIED', 'MISMATCH') THEN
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
                       v.provider || ':' || coalesce(object, ''), 'UTF8')), 'hex'),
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
-- 0185's body; new: public_check_stands for this type.
CREATE OR REPLACE FUNCTION verification_publishable(p_verification uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT coalesce((
    SELECT v.state = 'done' AND v.verdict = 'VERIFIED' AND v.rechecks_of IS NULL
       AND (v.type <> 'web.page_contains' OR public.public_check_stands(v.public_check_url, v.created_at))
       AND NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = v.org_id)
       AND EXISTS (SELECT 1 FROM public.verification_signatures s
                     JOIN public.receipt_signing_keys k ON k.kid = s.kid
                    WHERE s.verification_id = v.id AND s.org_id = v.org_id AND k.revoked_at IS NULL)
      FROM public.verifications v WHERE v.id = p_verification), false);
$$;
--> statement-breakpoint
-- 0185's body; new: this type's public row may stand before its signature.
CREATE OR REPLACE FUNCTION stamp_verification_publication() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (SELECT v.org_id FROM public.verifications v WHERE v.id = NEW.verification_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM public.reject_cross_org('verification_id');
  END IF;
  IF (SELECT u.org_id FROM public.users u WHERE u.id = NEW.actor_user_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM public.reject_cross_org('actor_user_id');
  END IF;
  NEW.occurred_at := clock_timestamp();
  -- The row of a check of a public page is written with its verdict, before its signature (ADR-038
  -- §2.5). public_verification asks verification_publishable at each read: unsigned, it answers nothing.
  IF NEW.public AND NOT public.verification_publishable(NEW.verification_id)
     AND NOT EXISTS (SELECT 1 FROM public.verifications v
                      WHERE v.id = NEW.verification_id AND v.type = 'web.page_contains'
                        AND v.verdict = 'VERIFIED' AND v.public_check_id = NEW.public_id
                        AND public.public_check_stands(v.public_check_url, v.created_at)) THEN
    RAISE EXCEPTION 'not_publishable: the verification is not eligible for a public page'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- 0153's body; new: the system organization's jobs are left to their own lane.
CREATE OR REPLACE FUNCTION claim_verification_job(p_limit integer, p_lease_seconds integer)
RETURNS TABLE (job_id uuid, claim_token uuid, lease_until timestamptz, claims integer,
               verification_id uuid, org_id uuid, type text, provider text, account_id uuid,
               object_id text, since timestamptz, tier text, payload jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.verification_jobs%ROWTYPE;
  v public.verifications%ROWTYPE;
  now_ timestamptz := pg_catalog.clock_timestamp();
  lease timestamptz;
  token uuid;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100
     OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 1 AND 600 THEN
    RAISE EXCEPTION 'claim_verification_job: limit 1-100, lease 1-600 s' USING ERRCODE = 'check_violation';
  END IF;
  lease := now_ + pg_catalog.make_interval(secs => p_lease_seconds);
  FOR j IN
    SELECT * FROM public.verification_jobs x
     WHERE ((x.status = 'queued' AND x.run_after <= now_)
        OR (x.status = 'claimed' AND x.lease_until <= now_))
       -- checks of public pages have a lane of their own (ADR-038 §2.7)
       AND x.org_id <> '00000000-0000-4000-8000-000000000038'
     ORDER BY x.run_after, x.id
     LIMIT p_limit
     FOR UPDATE OF x SKIP LOCKED
  LOOP
    IF j.claims >= 5 THEN
      PERFORM public.verification_give_up(j.id);
      CONTINUE;
    END IF;
    token := pg_catalog.gen_random_uuid();
    UPDATE public.verification_jobs x
       SET status = 'claimed', lease_until = lease, claim_token = token, claims = j.claims + 1
     WHERE x.id = j.id;
    SELECT * INTO v FROM public.verifications y WHERE y.id = j.verification_id;
    job_id := j.id; claim_token := token; lease_until := lease; claims := j.claims + 1;
    verification_id := v.id; org_id := v.org_id; type := v.type; provider := v.provider;
    account_id := v.account_id; object_id := v.object_id; since := v.since; tier := v.tier;
    payload := v.payload;
    RETURN NEXT;
  END LOOP;
END
$$;
--> statement-breakpoint
-- 0154's body; new: the job of a check of a public page is recorded by record_public_check only.
CREATE OR REPLACE FUNCTION record_verification_read(p_job uuid, p_claim uuid, p_checks jsonb, p_verdict text,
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
  IF NOT FOUND OR p_claim IS NULL OR j.org_id = '00000000-0000-4000-8000-000000000038' OR j.status <> 'claimed' OR j.claim_token IS DISTINCT FROM p_claim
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
-- 0177's body; new: no evidence pack for a check of a public page. Nobody has an account to ask for it.
CREATE OR REPLACE FUNCTION evidence_pack_signable(p_action uuid, p_verification uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.actions a WHERE a.id = p_action AND a.sandbox IS FALSE
                    AND a.execution_status IN ('SUCCEEDED', 'FAILED', 'UNKNOWN'))
      OR EXISTS (SELECT 1 FROM public.verifications v WHERE v.id = p_verification AND v.state = 'done'
                    AND v.type <> 'web.page_contains')
$$;
--> statement-breakpoint
-- 0035's body; new: the three counters of create_public_check move only inside it.
CREATE OR REPLACE FUNCTION rate_limit_hit(p_bucket text, p_window_seconds integer, p_max integer)
RETURNS TABLE(allowed boolean, max_hits integer, remaining integer, reset_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  t timestamptz := clock_timestamp();
  w timestamptz;
  n integer;
BEGIN
  IF p_bucket IS NULL OR p_window_seconds IS NULL OR p_max IS NULL
     OR p_window_seconds < 1 OR p_window_seconds > 86400 OR p_max < 1
     OR p_bucket LIKE 'signup:%' OR p_bucket ~ '^public_check_(all|site|host):' THEN
    RAISE EXCEPTION 'rate_limit_hit: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  w := to_timestamp(floor(extract(epoch FROM t) / p_window_seconds) * p_window_seconds);
  INSERT INTO public.rate_limit_buckets AS b (bucket, window_seconds, window_start, count)
    VALUES (p_bucket, p_window_seconds, w, 1)
    ON CONFLICT (bucket, window_seconds, window_start)
      DO UPDATE SET count = CASE WHEN b.count < 2147483647 THEN b.count + 1 ELSE b.count END
    RETURNING b.count INTO n;
  RETURN QUERY SELECT n <= p_max, p_max, greatest(p_max - n, 0),
                      w + make_interval(secs => p_window_seconds);
END
$$;
--> statement-breakpoint
-- The functions. None takes an organization: the system one is fixed here (hard rule 2).
--
-- create_public_check (the app, no org in the session): the check in `reading`, its event and its job
-- in one transaction (hard rule 3). The route has checked the request and taken its own counts; the
-- database keeps a last ceiling, whatever the route does: 1,000 checks a UTC day, 200 of one
-- registrable domain and 50 of one host (`www.` is the same host). The domain is p_site: the route
-- knows the endings, the database holds it against the host. The three counters are rows of
-- rate_limit_buckets, by hash, dropped with their day; one caller at a time holds them, and a refusal
-- undoes its own count. A withdrawal gives nothing back. Errors: LRC01 host_refused, LRC02 public_check_ceiling; nothing is stored.
-- request_sha256 is over the address and expected_sha256, never over the text: a plain hash of a short
-- text could be guessed. The form of the address is checked here first, so that the CHECK's own error,
-- which carries the row, does not come up.
CREATE FUNCTION create_public_check(p_id uuid, p_public_id text, p_url text, p_site text, p_contains text,
                                    p_expected_sha256 text, p_secret_sha256 text)
RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org constant uuid := '00000000-0000-4000-8000-000000000038';
  actor constant uuid := '00000000-0000-4000-8000-000000000138';
  host constant text := public.public_check_host(p_url);
  now_ constant timestamptz := pg_catalog.clock_timestamp();
  counter record;
  n integer;
BEGIN
  IF (pg_catalog.char_length(p_contains) BETWEEN 20 AND 500 AND pg_catalog.octet_length(p_url) <= 2048
      AND p_url ~ '^https://([a-z0-9]([a-z0-9-]*[a-z0-9])?[.])+[a-z]([a-z0-9-]*[a-z0-9])?(/[!-~]*)?$'
      AND p_site ~ '^[^.].*[.]' AND (host = p_site OR pg_catalog.right(host, pg_catalog.length(p_site) + 1) = '.' || p_site)) IS NOT TRUE THEN
    RAISE EXCEPTION 'create_public_check: an address of a public name, its domain, and a text of 20 to 500 characters'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF public.public_check_host_refused(host) THEN
    RAISE EXCEPTION 'host_refused' USING ERRCODE = 'LRC01';
  END IF;
  FOR counter IN SELECT * FROM (VALUES
      (1, 'public_check_all:', '', 1000),
      (2, 'public_check_site:', p_site, 200),
      (3, 'public_check_host:', pg_catalog.regexp_replace(host, '^www[.]', ''), 50)) c (place, kind, of, most) ORDER BY place
  LOOP
    INSERT INTO public.rate_limit_buckets AS b (bucket, window_seconds, window_start, count)
      VALUES (counter.kind || pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(counter.of, 'UTF8')), 'hex'), 86400,
              pg_catalog.to_timestamp(pg_catalog.floor(extract(epoch FROM now_) / 86400) * 86400), 1)
      ON CONFLICT (bucket, window_seconds, window_start) DO UPDATE SET count = b.count + 1
      RETURNING b.count INTO n;
    IF n > counter.most THEN
      RAISE EXCEPTION 'public_check_ceiling' USING ERRCODE = 'LRC02';
    END IF;
  END LOOP;
  -- The first check of all makes the organization and its actor, once.
  IF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = actor) THEN
    INSERT INTO public.organizations (id, kind, name, internal) VALUES (org, 'platform', 'Levyrail public checks', true)
      ON CONFLICT DO NOTHING;
    INSERT INTO public.users (id, org_id, display_name, role) VALUES (actor, org, 'Levyrail', 'viewer') ON CONFLICT DO NOTHING;
  END IF;
  INSERT INTO public.verifications (id, org_id, created_by_user_id, type, provider, since, tier, wait,
      idempotency_key, request_sha256, expected_sha256, payload, state, created_at, public_check_id,
      public_check_url, check_secret_sha256)
    VALUES (p_id, org, actor, 'web.page_contains', 'web', now_, 'lite', 'sync',
      'user:' || actor::text || ':' || p_id::text,
      pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to('web:' || p_url || ' ' || p_expected_sha256, 'UTF8')), 'hex'),
      p_expected_sha256, pg_catalog.jsonb_build_object('contains', p_contains), 'reading', now_, p_public_id,
      p_url, p_secret_sha256);
  INSERT INTO public.verification_events (id, org_id, verification_id, type, data, occurred_at)
    VALUES (pg_catalog.gen_random_uuid(), org, p_id, 'verify_only.created', '{"tier":"lite","wait":"sync"}'::jsonb, now_);
  INSERT INTO public.verification_jobs (id, org_id, verification_id, run_after, created_at)
    VALUES (pg_catalog.gen_random_uuid(), org, p_id, now_, now_);
  RETURN (SELECT v.created_at FROM public.verifications v WHERE v.id = p_id);
END
$$;
--> statement-breakpoint
-- Whether the asker has withdrawn it: the last word on its publication is "no". Null when there is none.
CREATE FUNCTION public_check_withdrawn(p_verification uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT NOT p.public FROM public.verification_publications p
   WHERE p.verification_id = p_verification ORDER BY p.seq DESC LIMIT 1;
$$;
--> statement-breakpoint
-- The end of a check, whichever way: its one entry in `checks`, the job done, the verdict with the
-- text cleared, the event, and for VERIFIED the publishing row by the system actor, unless the asker
-- withdrew it or it can have no page. The job is claimed and locked by the caller.
CREATE FUNCTION public_check_decide(p_job uuid, p_verdict text, p_code text, p_matched_by text,
                                    p_evidence jsonb, p_checked_at timestamptz)
RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.verification_jobs%ROWTYPE;
  v public.verifications%ROWTYPE;
  now_ constant timestamptz := pg_catalog.clock_timestamp();
  withdrawn boolean;
BEGIN
  SELECT * INTO STRICT j FROM public.verification_jobs x WHERE x.id = p_job;
  SELECT * INTO STRICT v FROM public.verifications y WHERE y.id = j.verification_id FOR UPDATE;
  withdrawn := coalesce(public.public_check_withdrawn(v.id), false);
  INSERT INTO public.verification_checks (id, org_id, verification_id, job_id, "check", result, code,
      evidence, checked_at, recorded_at)
    VALUES (pg_catalog.gen_random_uuid(), v.org_id, v.id, j.id, 'page_text',
      CASE p_verdict WHEN 'VERIFIED' THEN 'pass' WHEN 'MISMATCH' THEN 'fail' ELSE 'unknown' END,
      p_code, p_evidence, p_checked_at, now_);
  UPDATE public.verification_jobs x SET status = 'done', lease_until = NULL, claim_token = NULL WHERE x.id = j.id;
  UPDATE public.verifications y
     SET state = 'done', verdict = p_verdict, code = p_code,
         failed = CASE WHEN p_verdict = 'MISMATCH' THEN p_code END, matched_by = p_matched_by, payload = NULL,
         public_check_url = CASE WHEN withdrawn THEN NULL ELSE y.public_check_url END
   WHERE y.id = v.id;
  INSERT INTO public.verification_events (id, org_id, verification_id, type, data, occurred_at)
    VALUES (pg_catalog.gen_random_uuid(), v.org_id, v.id, 'verify_only.completed',
            pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object('verdict', p_verdict, 'code', p_code)), now_);
  IF p_verdict = 'VERIFIED' AND NOT withdrawn
     AND public.public_check_stands(v.public_check_url, v.created_at) THEN
    INSERT INTO public.verification_publications (id, org_id, verification_id, public, public_id, actor_user_id)
      VALUES (pg_catalog.gen_random_uuid(), v.org_id, v.id, true, v.public_check_id, v.created_by_user_id);
    INSERT INTO public.verification_events (id, org_id, verification_id, type, data, occurred_at)
      VALUES (pg_catalog.gen_random_uuid(), v.org_id, v.id, 'verify_only.published',
              pg_catalog.jsonb_build_object('public', true, 'public_id', v.public_check_id), now_);
  END IF;
END
$$;
--> statement-breakpoint
-- claim_public_check (the worker): the lane of its own (§2.7), one caller at a time. First it ends every
-- check that will not be read: a lost lease or a withdrawal (`read_interrupted`; hard rule 5),
-- the switch off (`switched_off`), a host refused meanwhile (`blocked_host`), 60 seconds without a
-- start (`timeout`). Then, with the switch on and fewer than two reads running, it gives out the
-- oldest one. Each check is claimed for a read at most once.
CREATE FUNCTION claim_public_check(p_on boolean, p_lease_seconds integer)
RETURNS TABLE (job_id uuid, claim_token uuid, lease_until timestamptz, verification_id uuid, url text, contains text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org constant uuid := '00000000-0000-4000-8000-000000000038';
  j public.verification_jobs%ROWTYPE;
  v public.verifications%ROWTYPE;
  now_ timestamptz;
  why text;
BEGIN
  IF p_on IS NULL OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 15 AND 120 THEN
    RAISE EXCEPTION 'claim_public_check: on or off, lease 15-120 s' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('public_check_lane', 0));
  now_ := pg_catalog.clock_timestamp();
  FOR j IN
    SELECT * FROM public.verification_jobs x
     WHERE x.org_id = org AND (x.status = 'queued' OR (x.status = 'claimed' AND x.lease_until <= now_))
     ORDER BY x.run_after, x.id FOR UPDATE OF x SKIP LOCKED
  LOOP
    SELECT * INTO STRICT v FROM public.verifications y WHERE y.id = j.verification_id;
    why := CASE WHEN j.status = 'claimed' OR public.public_check_withdrawn(v.id) THEN 'read_interrupted'
                WHEN NOT p_on THEN 'switched_off'
                WHEN public.public_check_host_refused(public.public_check_host(v.public_check_url)) THEN 'blocked_host'
                WHEN v.created_at <= now_ - interval '60 seconds' THEN 'timeout' END;
    IF why IS NULL THEN
      CONTINUE WHEN job_id IS NOT NULL
        OR (SELECT count(*) FROM public.verification_jobs x
             WHERE x.org_id = org AND x.status = 'claimed' AND x.lease_until > now_) >= 2;
      job_id := j.id; claim_token := pg_catalog.gen_random_uuid(); verification_id := v.id;
      lease_until := now_ + pg_catalog.make_interval(secs => p_lease_seconds);
      url := v.public_check_url; contains := v.payload ->> 'contains';
      UPDATE public.verification_jobs x
         SET status = 'claimed', claim_token = claim_public_check.claim_token,
             lease_until = claim_public_check.lease_until, claims = x.claims + 1
       WHERE x.id = j.id;
      CONTINUE;
    END IF;
    -- An entry in `checks` is written by a claimed job (0152).
    IF j.status = 'queued' THEN
      UPDATE public.verification_jobs x
         SET status = 'claimed', claim_token = pg_catalog.gen_random_uuid(),
             lease_until = now_ + interval '1 minute', claims = x.claims + 1
       WHERE x.id = j.id;
    END IF;
    PERFORM public.public_check_decide(j.id, 'UNVERIFIABLE', why, NULL, '{}'::jsonb, now_);
  END LOOP;
  IF job_id IS NOT NULL THEN
    RETURN NEXT;
  END IF;
END
$$;
--> statement-breakpoint
-- record_public_check (the worker, the live claim of the job): the verdict of the one read, by the
-- closed table of §2.4. The database works out `matched_by` from it, and holds the status of the answer
-- against it: no verdict on a text without a 200 (hard rule 6). The evidence has the named members
-- in their own forms only, so no address, path or text gets in. The time of the read is kept within
-- the check's own life. `read_interrupted`: the worker gives the check up, its answer fits no form here.
CREATE FUNCTION record_public_check(p_job uuid, p_claim uuid, p_verdict text, p_code text,
                                    p_evidence jsonb, p_checked_at timestamptz)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.verification_jobs%ROWTYPE;
  asked_at timestamptz;
  status constant jsonb := p_evidence -> 'status';
  fits boolean;
  matched boolean;
BEGIN
  SELECT * INTO j FROM public.verification_jobs x WHERE x.id = p_job FOR UPDATE;
  IF NOT FOUND OR p_claim IS NULL OR j.org_id <> '00000000-0000-4000-8000-000000000038'
     OR j.status <> 'claimed' OR j.claim_token IS DISTINCT FROM p_claim
     OR j.lease_until <= pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'public check job %: not a live claim for this token', p_job USING ERRCODE = 'lock_not_available';
  END IF;
  -- §2.4, the order: a 200 whose body was read (steps 4 to 8) is matched as `reported`.
  matched := p_verdict IN ('VERIFIED', 'MISMATCH')
    OR (p_verdict = 'UNVERIFIABLE' AND p_code IN ('content_type', 'charset', 'text_in_address', 'page_unreadable',
          'differs_in_form', 'not_in_page_text', 'body_end_unknown', 'page_needs_script'));
  fits := CASE p_verdict
    WHEN 'VERIFIED' THEN p_code IS NULL AND status = '200'
    WHEN 'MISMATCH' THEN p_code = 'text' AND status = '200'
    WHEN 'NOT_FOUND' THEN p_code = 'page_not_found' AND status IN ('404', '410')
    WHEN 'UNVERIFIABLE' THEN
      CASE WHEN matched THEN status = '200'
           WHEN p_code = 'http_status' THEN pg_catalog.jsonb_typeof(status) = 'number' AND status NOT IN ('200', '404', '410')
           ELSE p_code IN ('timeout', 'too_large', 'transport', 'blocked_host', 'blocked_address',
                           'address_refused', 'redirect_limit', 'compressed', 'read_interrupted') END
    END;
  IF fits IS NOT TRUE THEN
    RAISE EXCEPTION 'record_public_check: verdict %, code %, status % is not in the table of ADR-038 §2.4',
      p_verdict, p_code, status USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- What the evidence may hold, by name and by form; a page that was read has all of its facts.
  IF (pg_catalog.jsonb_typeof(p_evidence) = 'object' AND p_checked_at IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.jsonb_each(p_evidence) e
         WHERE (CASE e.key
                  WHEN 'fetched_at' THEN e.value::text ~ '^"20[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3])(:[0-5][0-9]){2}[.][0-9]{3}Z"$'
                  WHEN 'status' THEN e.value::text ~ '^[0-9]{1,3}$' -- up to three digits: some sites answer 999
                  WHEN 'type' THEN e.value IN ('"text/html"', '"text/plain"')
                  WHEN 'bytes' THEN e.value::text ~ '^[0-9]{1,7}$'
                  WHEN 'redirects' THEN e.value::text ~ '^[0-4]$' -- the fourth is counted and not followed
                  WHEN 'address_class' THEN e.value IN ('"public"', '"dev_allowed"')
                END) IS NOT TRUE)
      AND (NOT (matched OR p_evidence ? 'status') OR p_evidence ? 'fetched_at')
      AND (NOT matched OR p_evidence ?& ARRAY['type', 'bytes'] OR coalesce(p_code IN ('content_type', 'charset'), false))) IS NOT TRUE THEN
    RAISE EXCEPTION 'record_public_check: not the evidence of this read' USING ERRCODE = 'check_violation';
  END IF;
  SELECT v.created_at INTO STRICT asked_at FROM public.verifications v WHERE v.id = j.verification_id;
  PERFORM public.public_check_decide(j.id, p_verdict, p_code, CASE WHEN matched THEN 'reported' END, p_evidence,
    greatest(asked_at, least(p_checked_at, pg_catalog.clock_timestamp())));
END
$$;
--> statement-breakpoint
-- public_check_result (the app): the asker's read, for the id with the hash of the secret. No row for a
-- wrong secret, a withdrawn, an expired or an unknown check: one answer.
CREATE FUNCTION public_check_result(p_public_id text, p_secret_sha256 text)
RETURNS TABLE (verification_id uuid, state text, verdict text, code text, retention_until timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT v.id, v.state, v.verdict, v.code, v.created_at + interval '90 days'
    FROM public.verifications v
   WHERE v.public_check_id = p_public_id AND v.check_secret_sha256 = p_secret_sha256
     AND v.created_at > pg_catalog.statement_timestamp() - interval '90 days'
     AND public.public_check_withdrawn(v.id) IS NOT TRUE;
$$;
--> statement-breakpoint
-- withdraw_public_check (the app): true once, for the same checks as public_check_result. The page ends
-- and the address goes, at once or, while it is read, with the verdict. It never comes back.
CREATE FUNCTION withdraw_public_check(p_public_id text, p_secret_sha256 text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v public.verifications%ROWTYPE;
BEGIN
  SELECT * INTO v FROM public.verifications y
   WHERE y.public_check_id = p_public_id AND y.check_secret_sha256 = p_secret_sha256 FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM public.public_check_result(p_public_id, p_secret_sha256)) THEN
    RETURN false;
  END IF;
  INSERT INTO public.verification_publications (id, org_id, verification_id, public, public_id, actor_user_id)
    VALUES (pg_catalog.gen_random_uuid(), v.org_id, v.id, false, NULL, v.created_by_user_id);
  INSERT INTO public.verification_events (id, org_id, verification_id, type, data, occurred_at)
    VALUES (pg_catalog.gen_random_uuid(), v.org_id, v.id, 'verify_only.unpublished',
            '{"public":false,"public_id":null}'::jsonb, pg_catalog.clock_timestamp());
  IF v.state = 'done' THEN
    UPDATE public.verifications y SET public_check_url = NULL WHERE y.id = v.id;
  END IF;
  RETURN true;
END
$$;
--> statement-breakpoint
-- public_verification_host (the app): the host of a check, exactly while public_verification answers it.
CREATE FUNCTION public_verification_host(p_public_id text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT public.public_check_host(v.public_check_url)
    FROM public.public_verification(p_public_id) p JOIN public.verifications v ON v.id = p.verification_id;
$$;
--> statement-breakpoint
-- expire_public_checks (the worker): clears the addresses of ended checks whose 90 days are over or
-- whose host is refused now; how many it cleared.
CREATE FUNCTION expire_public_checks(p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  n integer;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'expire_public_checks: limit 1-1000' USING ERRCODE = 'check_violation';
  END IF;
  UPDATE public.verifications y SET public_check_url = NULL
   WHERE y.id IN (SELECT v.id FROM public.verifications v
                   WHERE v.public_check_url IS NOT NULL AND v.state = 'done'
                     AND (v.created_at <= pg_catalog.clock_timestamp() - interval '90 days'
                          OR EXISTS (SELECT 1 FROM public.public_check_refused_hosts)
                             AND public.public_check_host_refused(public.public_check_host(v.public_check_url)))
                   ORDER BY v.created_at LIMIT p_limit FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION create_public_check(uuid, text, text, text, text, text, text), public_check_withdrawn(uuid),
  public_check_decide(uuid, text, text, text, jsonb, timestamptz), claim_public_check(boolean, integer),
  record_public_check(uuid, uuid, text, text, jsonb, timestamptz), public_check_result(text, text),
  withdraw_public_check(text, text), public_verification_host(text), expire_public_checks(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION create_public_check(uuid, text, text, text, text, text, text),
  public_check_result(text, text), withdraw_public_check(text, text), public_verification_host(text) TO levyrail_app;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_public_check(boolean, integer),
  record_public_check(uuid, uuid, text, text, jsonb, timestamptz), expire_public_checks(integer) TO levyrail_worker;
