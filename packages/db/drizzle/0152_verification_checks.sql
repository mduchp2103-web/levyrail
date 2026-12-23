CREATE TABLE "verification_checks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"verification_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"check" text NOT NULL,
	"result" text NOT NULL,
	"code" text,
	"evidence" jsonb NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	CONSTRAINT "verification_checks_check_format" CHECK ("verification_checks"."check" ~ '^[a-z][a-z0-9_]{0,63}$'),
	CONSTRAINT "verification_checks_result_known" CHECK ("verification_checks"."result" IN ('pass', 'fail', 'unknown')),
	CONSTRAINT "verification_checks_shape" CHECK (("verification_checks"."result" = 'pass') = ("verification_checks"."code" IS NULL) AND ("verification_checks"."code" IS NULL OR "verification_checks"."code" ~ '^[a-z][a-z0-9_]{0,63}$')
        AND jsonb_typeof("verification_checks"."evidence") = 'object' AND octet_length("verification_checks"."evidence"::text) <= 16384)
);
--> statement-breakpoint
CREATE TABLE "verification_jobs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"verification_id" uuid NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"run_after" timestamp with time zone NOT NULL,
	"lease_until" timestamp with time zone,
	"claim_token" uuid,
	"claims" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "verification_jobs_status_known" CHECK ("verification_jobs"."status" IN ('queued', 'claimed', 'done', 'cancelled')),
	CONSTRAINT "verification_jobs_lease" CHECK (("verification_jobs"."status" = 'claimed') = ("verification_jobs"."lease_until" IS NOT NULL) AND ("verification_jobs"."status" = 'claimed') = ("verification_jobs"."claim_token" IS NOT NULL) AND "verification_jobs"."claims" >= 0)
);
--> statement-breakpoint
ALTER TABLE "verification_checks" ADD CONSTRAINT "verification_checks_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_checks" ADD CONSTRAINT "verification_checks_verification_id_verifications_id_fk" FOREIGN KEY ("verification_id") REFERENCES "public"."verifications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_checks" ADD CONSTRAINT "verification_checks_job_id_verification_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."verification_jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_jobs" ADD CONSTRAINT "verification_jobs_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_jobs" ADD CONSTRAINT "verification_jobs_verification_id_verifications_id_fk" FOREIGN KEY ("verification_id") REFERENCES "public"."verifications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "verification_checks_verification_idx" ON "verification_checks" USING btree ("verification_id","recorded_at");--> statement-breakpoint
CREATE UNIQUE INDEX "verification_checks_one_per_job" ON "verification_checks" USING btree ("job_id","check");--> statement-breakpoint
CREATE UNIQUE INDEX "verification_jobs_one_open" ON "verification_jobs" USING btree ("verification_id") WHERE "verification_jobs"."status" IN ('queued', 'claimed');--> statement-breakpoint
CREATE INDEX "verification_jobs_due_idx" ON "verification_jobs" USING btree ("status","run_after");--> statement-breakpoint
-- Hand-written from here. ADR-032 §3.9 part 2: the reads of a verification and its job queue.
-- * verification_checks: a ledger like verification_results. The tenant role reads its org's rows
--   and writes none; the owner functions write, on the database clock, a check of a job of the
--   same verification. Append-only; its evidence is in the erasure catalog (tombstone).
-- * verification_jobs: no tenant role reads or writes it (RLS on, no policy, no grant). A new job is
--   queued, unclaimed, on the database clock, of a verification of the same org; jobs are never
--   deleted (they hold no content: the erasure keeps them).
REVOKE ALL ON "verification_checks", "verification_jobs" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON "verification_checks" TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "verification_checks" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "verification_jobs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY verification_checks_read ON "verification_checks" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE FUNCTION verification_checks_writer() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT public.verification_writer_is_owner('public.verification_checks'::regclass) THEN
    RAISE EXCEPTION 'verification_checks: written by the verification functions only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.verification_jobs j
                  WHERE j.id = NEW.job_id AND j.verification_id = NEW.verification_id) THEN
    RAISE EXCEPTION 'verification_checks: the job is not of this verification'
      USING ERRCODE = 'check_violation';
  END IF;
  -- §3.9: a read is written before the verdict, by the job that holds the claim; never after.
  IF NOT EXISTS (SELECT 1 FROM public.verification_jobs j JOIN public.verifications v
                   ON v.id = j.verification_id
                  WHERE j.id = NEW.job_id AND j.status = 'claimed' AND v.state = 'reading') THEN
    RAISE EXCEPTION 'verification_checks: a read is written by a claimed job before the verdict'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM public.verification_checks c
              WHERE c.job_id = NEW.job_id AND c."check" = NEW."check") THEN
    RAISE EXCEPTION 'verification_checks: one row per check of a job' USING ERRCODE = 'unique_violation';
  END IF;
  IF NEW.checked_at > clock_timestamp() + interval '5 minutes' THEN
    RAISE EXCEPTION 'verification_checks: checked_at is in the future' USING ERRCODE = 'check_violation';
  END IF;
  NEW.recorded_at := clock_timestamp();
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER verification_checks_0_writer BEFORE INSERT ON "verification_checks"
  FOR EACH ROW EXECUTE FUNCTION verification_checks_writer();
--> statement-breakpoint
CREATE TRIGGER verification_checks_append_only BEFORE UPDATE OR DELETE ON "verification_checks"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER verification_checks_no_truncate BEFORE TRUNCATE ON "verification_checks"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER verification_checks_same_org BEFORE INSERT ON "verification_checks"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('verification_id:verifications', 'job_id:verification_jobs');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "verification_checks"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('tombstone', 'evidence');
--> statement-breakpoint
INSERT INTO "erasure_columns" ("tbl", "col", "kind", "pos") VALUES ('verification_checks', 'evidence', 'plain', 1);
--> statement-breakpoint
CREATE FUNCTION verification_jobs_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'verification_jobs: a job is never deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT public.verification_writer_is_owner('public.verification_jobs'::regclass) THEN
    RAISE EXCEPTION 'verification_jobs: written by the verification functions only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'queued' OR NEW.claims <> 0 THEN
      RAISE EXCEPTION 'verification_jobs: a new job is queued and unclaimed' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.verifications v
                    WHERE v.id = NEW.verification_id AND v.state = 'reading') THEN
      RAISE EXCEPTION 'verification_jobs: a job reads for a verification still reading'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.created_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.org_id, NEW.verification_id, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.org_id, OLD.verification_id, OLD.created_at) THEN
    RAISE EXCEPTION 'verification_jobs: a job keeps its verification' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status IN ('done', 'cancelled') THEN
    RAISE EXCEPTION 'verification_jobs: a finished job is final' USING ERRCODE = 'restrict_violation';
  END IF;
  -- ADR-001a: each claim is a new token, one more claim, a live lease; a claim ends done,
  -- cancelled or back in the queue; a queued job is cancelled or claimed, never done unread.
  IF NOT (
       (NEW.status = 'claimed' AND NEW.claims = OLD.claims + 1
          AND (OLD.status = 'queued' OR (OLD.status = 'claimed' AND OLD.lease_until <= clock_timestamp()))
          AND NEW.claim_token IS DISTINCT FROM OLD.claim_token AND NEW.lease_until > clock_timestamp())
    OR (NEW.status = 'claimed' AND OLD.status = 'claimed' AND NEW.claims = OLD.claims
          AND NEW.claim_token = OLD.claim_token AND NEW.lease_until >= OLD.lease_until)
    OR (NEW.status IN ('queued', 'done', 'cancelled') AND OLD.status = 'claimed' AND NEW.claims = OLD.claims)
    OR (NEW.status IN ('queued', 'cancelled') AND OLD.status = 'queued' AND NEW.claims = OLD.claims)) THEN
    RAISE EXCEPTION 'verification_jobs: not a step of the claim cycle' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER verification_jobs_0_guard BEFORE INSERT OR UPDATE OR DELETE ON "verification_jobs"
  FOR EACH ROW EXECUTE FUNCTION verification_jobs_guard();
--> statement-breakpoint
CREATE TRIGGER verification_jobs_no_truncate BEFORE TRUNCATE ON "verification_jobs"
  FOR EACH STATEMENT EXECUTE FUNCTION verification_jobs_guard();
--> statement-breakpoint
CREATE TRIGGER verification_jobs_same_org BEFORE INSERT ON "verification_jobs"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('verification_id:verifications');
--> statement-breakpoint
REVOKE ALL ON FUNCTION verification_checks_writer(), verification_jobs_guard() FROM PUBLIC;
