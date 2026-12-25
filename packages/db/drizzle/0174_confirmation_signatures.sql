CREATE TABLE "confirmation_sign_jobs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"confirmation_id" uuid NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"run_after" timestamp with time zone NOT NULL,
	"lease_until" timestamp with time zone,
	"claim_token" uuid,
	"claims" integer DEFAULT 0 NOT NULL,
	"lapses" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "confirmation_sign_jobs_status_known" CHECK ("confirmation_sign_jobs"."status" IN ('queued', 'claimed', 'done', 'cancelled')),
	CONSTRAINT "confirmation_sign_jobs_lease" CHECK (("confirmation_sign_jobs"."status" = 'claimed') = ("confirmation_sign_jobs"."lease_until" IS NOT NULL) AND ("confirmation_sign_jobs"."status" = 'claimed') = ("confirmation_sign_jobs"."claim_token" IS NOT NULL) AND "confirmation_sign_jobs"."claims" >= 0 AND "confirmation_sign_jobs"."lapses" >= 0 AND "confirmation_sign_jobs"."lapses" <= "confirmation_sign_jobs"."claims")
);
--> statement-breakpoint
CREATE TABLE "confirmation_signatures" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"confirmation_id" uuid NOT NULL,
	"kid" text NOT NULL,
	"payload" "bytea" NOT NULL,
	"payload_sha256" "bytea" NOT NULL,
	"signature" "bytea" NOT NULL,
	"signed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "confirmation_signatures_kid_key" UNIQUE("confirmation_id","kid"),
	CONSTRAINT "confirmation_signatures_payload_size" CHECK (octet_length("confirmation_signatures"."payload") BETWEEN 2 AND 16384),
	CONSTRAINT "confirmation_signatures_payload_sha256" CHECK ("confirmation_signatures"."payload_sha256" = sha256("confirmation_signatures"."payload")),
	CONSTRAINT "confirmation_signatures_signature_length" CHECK (octet_length("confirmation_signatures"."signature") = 64)
);
--> statement-breakpoint
ALTER TABLE "confirmation_sign_jobs" ADD CONSTRAINT "confirmation_sign_jobs_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "confirmation_sign_jobs" ADD CONSTRAINT "confirmation_sign_jobs_confirmation_id_receipt_confirmations_id_fk" FOREIGN KEY ("confirmation_id") REFERENCES "public"."receipt_confirmations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "confirmation_signatures" ADD CONSTRAINT "confirmation_signatures_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "confirmation_signatures" ADD CONSTRAINT "confirmation_signatures_confirmation_id_receipt_confirmations_id_fk" FOREIGN KEY ("confirmation_id") REFERENCES "public"."receipt_confirmations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "confirmation_signatures" ADD CONSTRAINT "confirmation_signatures_kid_receipt_signing_keys_kid_fk" FOREIGN KEY ("kid") REFERENCES "public"."receipt_signing_keys"("kid") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "confirmation_sign_jobs_one_open" ON "confirmation_sign_jobs" USING btree ("confirmation_id") WHERE "confirmation_sign_jobs"."status" IN ('queued', 'claimed');--> statement-breakpoint
CREATE INDEX "confirmation_sign_jobs_due_idx" ON "confirmation_sign_jobs" USING btree ("status","run_after");--> statement-breakpoint
CREATE INDEX "confirmation_signatures_org_idx" ON "confirmation_signatures" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "confirmation_signatures_kid_idx" ON "confirmation_signatures" USING btree ("kid");
--> statement-breakpoint
-- ADR-034 §3.3: where a confirmation's signature is kept, and the queue that has it signed. The forms are
-- those of a verification's (its store and its claim cycle), with two differences:
-- * A job is queued by the insert of the confirmation or the withdrawal, in that transaction (rule 3).
-- * The org's erasure deletes the signatures, as an action receipt's (ADR-018a §2.8): the payload holds
--   receipt_payload_sha256, which the erasure clears in the ledger. The ledger's row stays.
REVOKE ALL ON "confirmation_signatures", "confirmation_sign_jobs" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON "confirmation_signatures" TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "confirmation_signatures" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "confirmation_sign_jobs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY confirmation_signatures_read ON "confirmation_signatures" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE FUNCTION confirmation_signatures_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT public.verification_writer_is_owner('public.confirmation_signatures'::regclass) THEN
      RAISE EXCEPTION 'confirmation_signatures: a signature is written by record_confirmation_signature only'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.signed_at := pg_catalog.statement_timestamp();
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' AND pg_catalog.current_setting('levyrail.erasure', true) = 'on'
     AND EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = OLD.org_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'table % is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
CREATE TRIGGER confirmation_signatures_0_guard BEFORE INSERT OR UPDATE OR DELETE ON "confirmation_signatures"
  FOR EACH ROW EXECUTE FUNCTION confirmation_signatures_guard();
--> statement-breakpoint
CREATE TRIGGER confirmation_signatures_no_truncate BEFORE TRUNCATE ON "confirmation_signatures"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER confirmation_signatures_same_org BEFORE INSERT ON "confirmation_signatures"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('confirmation_id:receipt_confirmations');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "confirmation_signatures"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
-- The claim cycle of verification_sign_jobs.
CREATE FUNCTION confirmation_sign_jobs_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'confirmation_sign_jobs: a job is never deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT public.verification_writer_is_owner('public.confirmation_sign_jobs'::regclass) THEN
    RAISE EXCEPTION 'confirmation_sign_jobs: written by the database only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'queued' OR NEW.claims <> 0 OR NEW.lapses <> 0 THEN
      RAISE EXCEPTION 'confirmation_sign_jobs: a new job is queued and unclaimed' USING ERRCODE = 'check_violation';
    END IF;
    NEW.created_at := pg_catalog.clock_timestamp();
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.org_id, NEW.confirmation_id, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.org_id, OLD.confirmation_id, OLD.created_at) THEN
    RAISE EXCEPTION 'confirmation_sign_jobs: a job keeps its confirmation' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status IN ('done', 'cancelled') THEN
    RAISE EXCEPTION 'confirmation_sign_jobs: a finished job is final' USING ERRCODE = 'restrict_violation';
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
    RAISE EXCEPTION 'confirmation_sign_jobs: not a step of the claim cycle' USING ERRCODE = 'check_violation';
  END IF;
  -- done means signed: a job ends without a signature only as cancelled
  IF NEW.status = 'done' AND NOT EXISTS (SELECT 1 FROM public.confirmation_signatures s
                                           WHERE s.confirmation_id = NEW.confirmation_id) THEN
    RAISE EXCEPTION 'confirmation_sign_jobs: a job is done only once its confirmation is signed'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER confirmation_sign_jobs_0_guard BEFORE INSERT OR UPDATE OR DELETE ON "confirmation_sign_jobs"
  FOR EACH ROW EXECUTE FUNCTION confirmation_sign_jobs_guard();
--> statement-breakpoint
CREATE TRIGGER confirmation_sign_jobs_no_truncate BEFORE TRUNCATE ON "confirmation_sign_jobs"
  FOR EACH STATEMENT EXECUTE FUNCTION confirmation_sign_jobs_guard();
--> statement-breakpoint
CREATE TRIGGER confirmation_sign_jobs_same_org BEFORE INSERT ON "confirmation_sign_jobs"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('confirmation_id:receipt_confirmations');
--> statement-breakpoint
CREATE FUNCTION queue_confirmation_sign() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  INSERT INTO public.confirmation_sign_jobs (id, org_id, confirmation_id, run_after)
    VALUES (pg_catalog.gen_random_uuid(), NEW.org_id, NEW.id, pg_catalog.clock_timestamp());
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER receipt_confirmations_sign AFTER INSERT ON "receipt_confirmations"
  FOR EACH ROW EXECUTE FUNCTION queue_confirmation_sign();
--> statement-breakpoint
-- As claim_verification_sign_job: a job of an erased org is cancelled, never handed out.
CREATE FUNCTION claim_confirmation_sign_job(p_limit integer, p_lease_seconds integer)
RETURNS TABLE (job_id uuid, claim_token uuid, lease_until timestamptz, claims integer,
               confirmation_id uuid, org_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.confirmation_sign_jobs%ROWTYPE;
  now_ timestamptz := pg_catalog.clock_timestamp();
  lease timestamptz;
  token uuid;
  lapsed integer;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100
     OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 1 AND 600 THEN
    RAISE EXCEPTION 'claim_confirmation_sign_job: limit 1-100, lease 1-600 s' USING ERRCODE = 'check_violation';
  END IF;
  lease := now_ + pg_catalog.make_interval(secs => p_lease_seconds);
  FOR j IN
    SELECT * FROM public.confirmation_sign_jobs x
     WHERE (x.status = 'queued' AND x.run_after <= now_)
        OR (x.status = 'claimed' AND x.lease_until <= now_)
     ORDER BY x.run_after, x.id
     LIMIT p_limit
     FOR UPDATE OF x SKIP LOCKED
  LOOP
    -- a lease that ran out (no record, no release: the worker died on this job) is a lapse
    lapsed := CASE WHEN j.status = 'claimed' THEN 1 ELSE 0 END;
    IF EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = j.org_id) THEN
      UPDATE public.confirmation_sign_jobs x
         SET status = 'cancelled', lease_until = NULL, claim_token = NULL, lapses = j.lapses + lapsed
       WHERE x.id = j.id;
      CONTINUE;
    END IF;
    -- the backstop: a job whose lease lapsed 10 times is ended, never handed to a dying worker for
    -- good. A release (the worker's own wait: signing off, a refusal it retries) is not a lapse.
    -- A cancelled job with lapses = 10 is what the after-deploy check counts.
    IF j.lapses + lapsed >= 10 THEN
      UPDATE public.confirmation_sign_jobs x
         SET status = 'cancelled', lease_until = NULL, claim_token = NULL, lapses = j.lapses + lapsed
       WHERE x.id = j.id;
      CONTINUE;
    END IF;
    token := pg_catalog.gen_random_uuid();
    UPDATE public.confirmation_sign_jobs x
       SET status = 'claimed', lease_until = lease, claim_token = token, claims = j.claims + 1,
           lapses = j.lapses + lapsed
     WHERE x.id = j.id;
    job_id := j.id; claim_token := token; lease_until := lease; claims := j.claims + 1;
    confirmation_id := j.confirmation_id; org_id := j.org_id;
    RETURN NEXT;
  END LOOP;
END
$$;
--> statement-breakpoint
CREATE FUNCTION release_confirmation_sign_job(p_job uuid, p_claim uuid, p_retry_seconds integer)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE n integer;
BEGIN
  IF p_retry_seconds IS NULL OR p_retry_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION 'release_confirmation_sign_job: retry 1-3600 s' USING ERRCODE = 'check_violation';
  END IF;
  UPDATE public.confirmation_sign_jobs x
     SET status = 'queued', lease_until = NULL, claim_token = NULL,
         run_after = pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => p_retry_seconds)
   WHERE x.id = p_job AND x.status = 'claimed' AND x.claim_token = p_claim
     AND x.lease_until > pg_catalog.clock_timestamp();
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END
$$;
--> statement-breakpoint
-- The erasure's step, with the signatures (the rest is unchanged).
CREATE OR REPLACE FUNCTION confirmation_erase(p_orgs uuid[]) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  n bigint;
  c jsonb := '{}'::jsonb;
BEGIN
  DELETE FROM public.confirmation_signatures s WHERE s.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || pg_catalog.jsonb_build_object('confirmation_signatures_deleted', n);
  DELETE FROM public.client_confirmation_emails m WHERE m.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || pg_catalog.jsonb_build_object('client_confirmation_emails_deleted', n);
  INSERT INTO public.confirmation_events (id, org_id, type, request_id, occurred_at)
    SELECT pg_catalog.gen_random_uuid(), q.org_id, 'confirmation.request_voided', q.id, pg_catalog.clock_timestamp()
      FROM public.confirmation_requests q WHERE q.org_id = ANY (p_orgs) AND q.status = 'open';
  UPDATE public.confirmation_requests q
     SET email = NULL, token_hash = NULL,
         closed_at = coalesce(q.closed_at, pg_catalog.clock_timestamp()),
         status = CASE WHEN q.status = 'open' THEN 'voided' ELSE q.status END
   WHERE q.org_id = ANY (p_orgs) AND (q.email IS NOT NULL OR q.token_hash IS NOT NULL OR q.status = 'open');
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || pg_catalog.jsonb_build_object('confirmation_requests_redacted', n);
  UPDATE public.receipt_confirmations x SET receipt_payload_sha256 = NULL
   WHERE x.org_id = ANY (p_orgs) AND x.receipt_payload_sha256 IS NOT NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN c || pg_catalog.jsonb_build_object('receipt_confirmations_redacted', n);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION confirmation_signatures_guard(), confirmation_sign_jobs_guard(), queue_confirmation_sign(),
  claim_confirmation_sign_job(integer, integer), release_confirmation_sign_job(uuid, uuid, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_confirmation_sign_job(integer, integer),
  release_confirmation_sign_job(uuid, uuid, integer) TO levyrail_worker;
