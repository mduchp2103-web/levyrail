CREATE TABLE "verification_sign_jobs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"verification_id" uuid NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"run_after" timestamp with time zone NOT NULL,
	"lease_until" timestamp with time zone,
	"claim_token" uuid,
	"claims" integer DEFAULT 0 NOT NULL,
	"lapses" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "verification_sign_jobs_status_known" CHECK ("verification_sign_jobs"."status" IN ('queued', 'claimed', 'done', 'cancelled')),
	CONSTRAINT "verification_sign_jobs_lease" CHECK (("verification_sign_jobs"."status" = 'claimed') = ("verification_sign_jobs"."lease_until" IS NOT NULL) AND ("verification_sign_jobs"."status" = 'claimed') = ("verification_sign_jobs"."claim_token" IS NOT NULL) AND "verification_sign_jobs"."claims" >= 0 AND "verification_sign_jobs"."lapses" >= 0 AND "verification_sign_jobs"."lapses" <= "verification_sign_jobs"."claims")
);
--> statement-breakpoint
CREATE TABLE "verification_signatures" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"verification_id" uuid NOT NULL,
	"kid" text NOT NULL,
	"payload" "bytea" NOT NULL,
	"payload_sha256" "bytea" NOT NULL,
	"signature" "bytea" NOT NULL,
	"signed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "verification_signatures_kid_key" UNIQUE("verification_id","kid"),
	CONSTRAINT "verification_signatures_payload_size" CHECK (octet_length("verification_signatures"."payload") BETWEEN 2 AND 16384),
	CONSTRAINT "verification_signatures_payload_sha256" CHECK ("verification_signatures"."payload_sha256" = sha256("verification_signatures"."payload")),
	CONSTRAINT "verification_signatures_signature_length" CHECK (octet_length("verification_signatures"."signature") = 64)
);
--> statement-breakpoint
ALTER TABLE "verification_sign_jobs" ADD CONSTRAINT "verification_sign_jobs_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_sign_jobs" ADD CONSTRAINT "verification_sign_jobs_verification_id_verifications_id_fk" FOREIGN KEY ("verification_id") REFERENCES "public"."verifications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_signatures" ADD CONSTRAINT "verification_signatures_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_signatures" ADD CONSTRAINT "verification_signatures_verification_id_verifications_id_fk" FOREIGN KEY ("verification_id") REFERENCES "public"."verifications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_signatures" ADD CONSTRAINT "verification_signatures_kid_receipt_signing_keys_kid_fk" FOREIGN KEY ("kid") REFERENCES "public"."receipt_signing_keys"("kid") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "verification_sign_jobs_one_open" ON "verification_sign_jobs" USING btree ("verification_id") WHERE "verification_sign_jobs"."status" IN ('queued', 'claimed');--> statement-breakpoint
CREATE INDEX "verification_sign_jobs_due_idx" ON "verification_sign_jobs" USING btree ("status","run_after");--> statement-breakpoint
CREATE INDEX "verification_signatures_org_idx" ON "verification_signatures" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "verification_signatures_kid_idx" ON "verification_signatures" USING btree ("kid");--> statement-breakpoint
-- Hand-written from here. ADR-032 §3.6, §3.9 (plan §7 step 6, part 1): where a verification's
-- signature is kept, and the queue that has it signed.
-- * verification_signatures: a tenant table. The app reads its org's rows; no runtime role writes:
--   the owner writer (next migration) inserts, on the statement clock. Append-only, with no delete
--   either: unlike an action's (0114: its payload holds the target host and check times), a
--   verification's payload holds only hashes, verdicts and fixed labels, so §3.9 keeps it after an
--   erasure. A signature of an erased org is refused (erasure gate).
-- * verification_sign_jobs: no tenant role reads or writes it (RLS on, no policy, no grant). The
--   database queues one in the transaction that decides a verification (reading -> done), whichever
--   function decided it, unless the org is erased; only the worker claims one. Never deleted.
REVOKE ALL ON "verification_signatures", "verification_sign_jobs" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON "verification_signatures" TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "verification_signatures" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "verification_sign_jobs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY verification_signatures_read ON "verification_signatures" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE FUNCTION verification_signatures_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT public.verification_writer_is_owner('public.verification_signatures'::regclass) THEN
      RAISE EXCEPTION 'verification_signatures: a signature is written by record_verification_signature only'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.verifications v
                    WHERE v.id = NEW.verification_id AND v.state = 'done') THEN
      RAISE EXCEPTION 'verification_signatures: only a decided verification is signed'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.signed_at := pg_catalog.statement_timestamp();
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'table % is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
CREATE TRIGGER verification_signatures_0_writer BEFORE INSERT ON "verification_signatures"
  FOR EACH ROW EXECUTE FUNCTION verification_signatures_guard();
--> statement-breakpoint
CREATE TRIGGER verification_signatures_append_only BEFORE UPDATE OR DELETE ON "verification_signatures"
  FOR EACH ROW EXECUTE FUNCTION verification_signatures_guard();
--> statement-breakpoint
CREATE TRIGGER verification_signatures_no_truncate BEFORE TRUNCATE ON "verification_signatures"
  FOR EACH STATEMENT EXECUTE FUNCTION verification_signatures_guard();
--> statement-breakpoint
CREATE TRIGGER verification_signatures_same_org BEFORE INSERT ON "verification_signatures"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('verification_id:verifications');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "verification_signatures"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
-- The claim cycle of verification_jobs (0152), for a decided verification.
CREATE FUNCTION verification_sign_jobs_guard() RETURNS trigger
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
  -- done means signed: a job ends without a signature only as cancelled
  IF NEW.status = 'done' AND NOT EXISTS (SELECT 1 FROM public.verification_signatures s
                                           WHERE s.verification_id = NEW.verification_id) THEN
    RAISE EXCEPTION 'verification_sign_jobs: a job is done only once its verification is signed'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER verification_sign_jobs_0_guard BEFORE INSERT OR UPDATE OR DELETE ON "verification_sign_jobs"
  FOR EACH ROW EXECUTE FUNCTION verification_sign_jobs_guard();
--> statement-breakpoint
CREATE TRIGGER verification_sign_jobs_no_truncate BEFORE TRUNCATE ON "verification_sign_jobs"
  FOR EACH STATEMENT EXECUTE FUNCTION verification_sign_jobs_guard();
--> statement-breakpoint
CREATE TRIGGER verification_sign_jobs_same_org BEFORE INSERT ON "verification_sign_jobs"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('verification_id:verifications');
--> statement-breakpoint
-- The enqueue: in the transaction that decides (record_verification_read, verification_give_up,
-- or any later owner function), never by a caller. Not for an erased org.
CREATE FUNCTION queue_verification_sign() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  INSERT INTO public.verification_sign_jobs (id, org_id, verification_id, run_after)
    SELECT pg_catalog.gen_random_uuid(), NEW.org_id, NEW.id, pg_catalog.clock_timestamp()
     WHERE NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = NEW.org_id)
    ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER verifications_sign AFTER UPDATE OF state ON "verifications"
  FOR EACH ROW WHEN (OLD.state = 'reading' AND NEW.state = 'done')
  EXECUTE FUNCTION queue_verification_sign();
--> statement-breakpoint
-- The worker's claim, as claim_verification_job (0153). A job of an erased org is cancelled, not
-- handed out: it ends without a signature. A job is retried (release_verification_sign_job sets its
-- next try) until signed. A lease that runs out is a lapse; at the 10th lapse the job is cancelled.
CREATE FUNCTION claim_verification_sign_job(p_limit integer, p_lease_seconds integer)
RETURNS TABLE (job_id uuid, claim_token uuid, lease_until timestamptz, claims integer,
               verification_id uuid, org_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.verification_sign_jobs%ROWTYPE;
  now_ timestamptz := pg_catalog.clock_timestamp();
  lease timestamptz;
  token uuid;
  lapsed integer;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100
     OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 1 AND 600 THEN
    RAISE EXCEPTION 'claim_verification_sign_job: limit 1-100, lease 1-600 s' USING ERRCODE = 'check_violation';
  END IF;
  lease := now_ + pg_catalog.make_interval(secs => p_lease_seconds);
  FOR j IN
    SELECT * FROM public.verification_sign_jobs x
     WHERE (x.status = 'queued' AND x.run_after <= now_)
        OR (x.status = 'claimed' AND x.lease_until <= now_)
     ORDER BY x.run_after, x.id
     LIMIT p_limit
     FOR UPDATE OF x SKIP LOCKED
  LOOP
    -- a lease that ran out (no record, no release: the worker died on this job) is a lapse
    lapsed := CASE WHEN j.status = 'claimed' THEN 1 ELSE 0 END;
    IF EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = j.org_id) THEN
      UPDATE public.verification_sign_jobs x
         SET status = 'cancelled', lease_until = NULL, claim_token = NULL, lapses = j.lapses + lapsed
       WHERE x.id = j.id;
      CONTINUE;
    END IF;
    -- the backstop: a job whose lease lapsed 10 times is ended, never handed to a dying worker for
    -- good. A release (the worker's own wait: signing off, a refusal it retries) is not a lapse.
    -- A cancelled job with lapses = 10 is what the after-deploy check counts.
    IF j.lapses + lapsed >= 10 THEN
      UPDATE public.verification_sign_jobs x
         SET status = 'cancelled', lease_until = NULL, claim_token = NULL, lapses = j.lapses + lapsed
       WHERE x.id = j.id;
      CONTINUE;
    END IF;
    token := pg_catalog.gen_random_uuid();
    UPDATE public.verification_sign_jobs x
       SET status = 'claimed', lease_until = lease, claim_token = token, claims = j.claims + 1,
           lapses = j.lapses + lapsed
     WHERE x.id = j.id;
    job_id := j.id; claim_token := token; lease_until := lease; claims := j.claims + 1;
    verification_id := j.verification_id; org_id := j.org_id;
    RETURN NEXT;
  END LOOP;
END
$$;
--> statement-breakpoint
-- The claim holder gives a job back after a failed try; it is claimable again after p_retry_seconds.
-- A stale or foreign claim changes nothing and returns false.
CREATE FUNCTION release_verification_sign_job(p_job uuid, p_claim uuid, p_retry_seconds integer)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE n integer;
BEGIN
  IF p_retry_seconds IS NULL OR p_retry_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION 'release_verification_sign_job: retry 1-3600 s' USING ERRCODE = 'check_violation';
  END IF;
  UPDATE public.verification_sign_jobs x
     SET status = 'queued', lease_until = NULL, claim_token = NULL,
         run_after = pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => p_retry_seconds)
   WHERE x.id = p_job AND x.status = 'claimed' AND x.claim_token = p_claim
     AND x.lease_until > pg_catalog.clock_timestamp();
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION verification_signatures_guard(), verification_sign_jobs_guard(),
  queue_verification_sign(), claim_verification_sign_job(integer, integer),
  release_verification_sign_job(uuid, uuid, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_verification_sign_job(integer, integer),
  release_verification_sign_job(uuid, uuid, integer) TO levyrail_worker;
--> statement-breakpoint
-- Verifications decided before this migration are signed too.
INSERT INTO verification_sign_jobs (id, org_id, verification_id, run_after)
  SELECT gen_random_uuid(), v.org_id, v.id, clock_timestamp()
    FROM verifications v
   WHERE v.state = 'done'
     AND NOT EXISTS (SELECT 1 FROM org_content_erasures e WHERE e.org_id = v.org_id);
