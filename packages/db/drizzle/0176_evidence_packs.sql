CREATE TABLE "evidence_pack_sign_jobs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"action_id" uuid,
	"verification_id" uuid,
	"audience" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"run_after" timestamp with time zone NOT NULL,
	"lease_until" timestamp with time zone,
	"claim_token" uuid,
	"claims" integer DEFAULT 0 NOT NULL,
	"lapses" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "evidence_pack_sign_jobs_audience_known" CHECK ("evidence_pack_sign_jobs"."audience" IN ('private', 'private_withheld', 'public')),
	CONSTRAINT "evidence_pack_sign_jobs_status_known" CHECK ("evidence_pack_sign_jobs"."status" IN ('queued', 'claimed', 'done', 'cancelled')),
	CONSTRAINT "evidence_pack_sign_jobs_receipt" CHECK (num_nonnulls("evidence_pack_sign_jobs"."action_id", "evidence_pack_sign_jobs"."verification_id") = 1 AND ("evidence_pack_sign_jobs"."audience" <> 'public' OR "evidence_pack_sign_jobs"."action_id" IS NOT NULL)),
	CONSTRAINT "evidence_pack_sign_jobs_lease" CHECK (("evidence_pack_sign_jobs"."status" = 'claimed') = ("evidence_pack_sign_jobs"."lease_until" IS NOT NULL) AND ("evidence_pack_sign_jobs"."status" = 'claimed') = ("evidence_pack_sign_jobs"."claim_token" IS NOT NULL) AND "evidence_pack_sign_jobs"."claims" >= 0 AND "evidence_pack_sign_jobs"."lapses" >= 0 AND "evidence_pack_sign_jobs"."lapses" <= "evidence_pack_sign_jobs"."claims")
);
--> statement-breakpoint
CREATE TABLE "evidence_packs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "evidence_packs_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"org_id" uuid NOT NULL,
	"action_id" uuid,
	"verification_id" uuid,
	"audience" text NOT NULL,
	"manifest" "bytea" NOT NULL,
	"summary_pdf" "bytea",
	"kid" text NOT NULL,
	"payload" "bytea" NOT NULL,
	"payload_sha256" "bytea" NOT NULL,
	"signature" "bytea" NOT NULL,
	"signed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "evidence_packs_seq_unique" UNIQUE("seq"),
	CONSTRAINT "evidence_packs_audience_known" CHECK ("evidence_packs"."audience" IN ('private', 'private_withheld', 'public')),
	CONSTRAINT "evidence_packs_one_receipt" CHECK (num_nonnulls("evidence_packs"."action_id", "evidence_packs"."verification_id") = 1),
	CONSTRAINT "evidence_packs_public_action" CHECK ("evidence_packs"."audience" <> 'public' OR "evidence_packs"."action_id" IS NOT NULL),
	CONSTRAINT "evidence_packs_sizes" CHECK (octet_length("evidence_packs"."manifest") BETWEEN 2 AND 26214400 AND octet_length("evidence_packs"."summary_pdf") BETWEEN 1 AND 26214400 AND octet_length("evidence_packs"."payload") BETWEEN 2 AND 16384),
	CONSTRAINT "evidence_packs_payload_sha256" CHECK ("evidence_packs"."payload_sha256" = sha256("evidence_packs"."payload")),
	CONSTRAINT "evidence_packs_signature_length" CHECK (octet_length("evidence_packs"."signature") = 64)
);
--> statement-breakpoint
ALTER TABLE "evidence_pack_sign_jobs" ADD CONSTRAINT "evidence_pack_sign_jobs_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_pack_sign_jobs" ADD CONSTRAINT "evidence_pack_sign_jobs_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_pack_sign_jobs" ADD CONSTRAINT "evidence_pack_sign_jobs_verification_id_verifications_id_fk" FOREIGN KEY ("verification_id") REFERENCES "public"."verifications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_packs" ADD CONSTRAINT "evidence_packs_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_packs" ADD CONSTRAINT "evidence_packs_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_packs" ADD CONSTRAINT "evidence_packs_verification_id_verifications_id_fk" FOREIGN KEY ("verification_id") REFERENCES "public"."verifications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_packs" ADD CONSTRAINT "evidence_packs_kid_receipt_signing_keys_kid_fk" FOREIGN KEY ("kid") REFERENCES "public"."receipt_signing_keys"("kid") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "evidence_pack_sign_jobs_one_queued" ON "evidence_pack_sign_jobs" USING btree (coalesce("action_id", "verification_id"),"audience") WHERE "evidence_pack_sign_jobs"."status" = 'queued';--> statement-breakpoint
CREATE UNIQUE INDEX "evidence_pack_sign_jobs_one_claimed" ON "evidence_pack_sign_jobs" USING btree (coalesce("action_id", "verification_id"),"audience") WHERE "evidence_pack_sign_jobs"."status" = 'claimed';--> statement-breakpoint
CREATE INDEX "evidence_pack_sign_jobs_due_idx" ON "evidence_pack_sign_jobs" USING btree ("status","run_after");--> statement-breakpoint
CREATE INDEX "evidence_packs_action_idx" ON "evidence_packs" USING btree ("action_id","audience","seq");--> statement-breakpoint
CREATE INDEX "evidence_packs_verification_idx" ON "evidence_packs" USING btree ("verification_id","audience","seq");--> statement-breakpoint
CREATE INDEX "evidence_packs_org_idx" ON "evidence_packs" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "evidence_packs_kid_idx" ON "evidence_packs" USING btree ("kid");
--> statement-breakpoint
-- ADR-034 §4.2, §4.3: where a receipt's signed evidence-pack lists are kept, and the queue that has them
-- built. The queue is filled, and the lists are written, by the functions of the two migrations that follow.
-- * A tenant session reads the lists of its own org and of its clients. Which of the three lists a caller
--   may see (`private` names the hashes of the snapshot files) is the route's to choose (§4.1).
-- * A list, its payload and its signature never change. Only the latest list of a receipt and audience is
--   ever served, so only it keeps the bytes of its PDF.
-- * The org's erasure deletes the rows (§4.3). The queue has no content and no zz_erasure_guard: its
--   insert is part of a tenant's write that passed the gate, and a job of an erased org is never handed out.
REVOKE ALL ON "evidence_packs", "evidence_pack_sign_jobs" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON "evidence_packs" TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "evidence_packs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "evidence_pack_sign_jobs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY evidence_packs_read ON "evidence_packs" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE FUNCTION evidence_packs_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT public.verification_writer_is_owner('public.evidence_packs'::regclass) THEN
      RAISE EXCEPTION 'evidence_packs: a list is written by record_evidence_pack only'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.signed_at := pg_catalog.statement_timestamp();
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' AND pg_catalog.current_setting('levyrail.erasure', true) = 'on'
     AND EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = OLD.org_id) THEN
    RETURN OLD;
  END IF;
  -- a replaced list gives up its PDF, and nothing else
  IF TG_OP = 'UPDATE' AND NEW.summary_pdf IS NULL
     AND public.verification_writer_is_owner('public.evidence_packs'::regclass) THEN
    NEW.summary_pdf := OLD.summary_pdf;
    IF NEW IS NOT DISTINCT FROM OLD
       AND EXISTS (SELECT 1 FROM public.evidence_packs p
                    WHERE p.audience = OLD.audience AND p.seq > OLD.seq
                      AND (p.action_id = OLD.action_id OR p.verification_id = OLD.verification_id)) THEN
      NEW.summary_pdf := NULL;
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'table % is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
CREATE TRIGGER evidence_packs_0_guard BEFORE INSERT OR UPDATE OR DELETE ON "evidence_packs"
  FOR EACH ROW EXECUTE FUNCTION evidence_packs_guard();
--> statement-breakpoint
CREATE TRIGGER evidence_packs_no_truncate BEFORE TRUNCATE ON "evidence_packs"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER evidence_packs_same_org BEFORE INSERT ON "evidence_packs"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('action_id:actions', 'verification_id:verifications');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "evidence_packs"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
-- The claim cycle of confirmation_sign_jobs.
CREATE FUNCTION evidence_pack_sign_jobs_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'evidence_pack_sign_jobs: a job is never deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT public.verification_writer_is_owner('public.evidence_pack_sign_jobs'::regclass) THEN
    RAISE EXCEPTION 'evidence_pack_sign_jobs: written by the database only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'queued' OR NEW.claims <> 0 OR NEW.lapses <> 0 THEN
      RAISE EXCEPTION 'evidence_pack_sign_jobs: a new job is queued and unclaimed' USING ERRCODE = 'check_violation';
    END IF;
    NEW.created_at := pg_catalog.clock_timestamp();
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.org_id, NEW.action_id, NEW.verification_id, NEW.audience, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.org_id, OLD.action_id, OLD.verification_id, OLD.audience, OLD.created_at) THEN
    RAISE EXCEPTION 'evidence_pack_sign_jobs: a job keeps its receipt and audience' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status IN ('done', 'cancelled') THEN
    RAISE EXCEPTION 'evidence_pack_sign_jobs: a finished job is final' USING ERRCODE = 'restrict_violation';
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
    -- another change of the same receipt joins the job that waits
    OR (NEW.status IN ('queued', 'cancelled') AND OLD.status = 'queued' AND NEW.claims = OLD.claims
        AND NEW.lapses = OLD.lapses)) THEN
    RAISE EXCEPTION 'evidence_pack_sign_jobs: not a step of the claim cycle' USING ERRCODE = 'check_violation';
  END IF;
  -- done means that the receipt and audience have a signed list: a job ends without one only as cancelled
  IF NEW.status = 'done' AND NOT EXISTS (
       SELECT 1 FROM public.evidence_packs p
        WHERE p.audience = NEW.audience AND (p.action_id = NEW.action_id OR p.verification_id = NEW.verification_id)) THEN
    RAISE EXCEPTION 'evidence_pack_sign_jobs: a job is done only once its list is signed'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER evidence_pack_sign_jobs_0_guard BEFORE INSERT OR UPDATE OR DELETE ON "evidence_pack_sign_jobs"
  FOR EACH ROW EXECUTE FUNCTION evidence_pack_sign_jobs_guard();
--> statement-breakpoint
CREATE TRIGGER evidence_pack_sign_jobs_no_truncate BEFORE TRUNCATE ON "evidence_pack_sign_jobs"
  FOR EACH STATEMENT EXECUTE FUNCTION evidence_pack_sign_jobs_guard();
--> statement-breakpoint
CREATE TRIGGER evidence_pack_sign_jobs_same_org BEFORE INSERT ON "evidence_pack_sign_jobs"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('action_id:actions', 'verification_id:verifications');
--> statement-breakpoint
-- The erasure's step, with the lists (the rest is unchanged).
CREATE OR REPLACE FUNCTION confirmation_erase(p_orgs uuid[]) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  n bigint;
  c jsonb := '{}'::jsonb;
BEGIN
  DELETE FROM public.evidence_packs p WHERE p.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || pg_catalog.jsonb_build_object('evidence_packs_deleted', n);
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
REVOKE ALL ON FUNCTION evidence_packs_guard(), evidence_pack_sign_jobs_guard() FROM PUBLIC;
