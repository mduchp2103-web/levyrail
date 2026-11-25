CREATE TABLE "verification_results" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"job_id" uuid,
	"check" text NOT NULL,
	"result" text NOT NULL,
	"address_class" text,
	"evidence" jsonb NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "verification_results_check_known" CHECK ("verification_results"."check" IN ('rest_readback', 'public_url')),
	CONSTRAINT "verification_results_result_known" CHECK ("verification_results"."result" IN ('pass', 'fail', 'unknown')),
	CONSTRAINT "verification_results_address_class_known" CHECK ("verification_results"."address_class" IS NULL OR "verification_results"."address_class" IN ('public', 'dev_allowed'))
);
--> statement-breakpoint
ALTER TABLE "verification_results" ADD CONSTRAINT "verification_results_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_results" ADD CONSTRAINT "verification_results_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "verification_results_action_idx" ON "verification_results" USING btree ("action_id","recorded_at");--> statement-breakpoint
-- LEV-003c (ADR-001 §8, ADR-001c §3): verifier evidence. Append-only, tenant-scoped, same org as
-- its action; a passing public check says where the page was reached (public or dev_allowed).
ALTER TABLE "verification_results" ADD CONSTRAINT "verification_results_public_pass_has_address"
  CHECK ("check" <> 'public_url' OR "result" <> 'pass' OR "address_class" IS NOT NULL);
--> statement-breakpoint
GRANT SELECT, INSERT ON verification_results TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "verification_results" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY verification_results_tenant ON "verification_results" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER verification_results_no_truncate BEFORE TRUNCATE ON "verification_results"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER verification_results_append_only BEFORE UPDATE OR DELETE ON "verification_results"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER verification_results_same_org BEFORE INSERT ON "verification_results"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('action_id:actions');
--> statement-breakpoint
-- A verification event must cite the evidence rows of its run (rule 6; Codex review of #110).
-- Checked at commit, so rows and event may be written in either order in one transaction:
--   * data.results is a non-empty array of verification_results ids, all of this action and org;
--   * the cited rows all belong to one job, which is a 'verify' job of the same action and org;
--   * VERIFIED needs a passing rest_readback AND a passing public_url among them;
--   * FAILED needs at least one 'fail' row; UNKNOWN needs no 'fail' and not both passes.
CREATE OR REPLACE FUNCTION check_verification_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  ids uuid[];
  cited integer;
  jobs_cited integer;
  job uuid;
  rest_pass boolean;
  public_pass boolean;
  any_fail boolean;
  ok boolean;
BEGIN
  IF NEW.axis <> 'verification' THEN RETURN NULL; END IF;
  IF jsonb_typeof(NEW.data->'results') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'action %: verification event without its evidence rows', NEW.action_id
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT coalesce(array_agg(DISTINCT v::uuid), '{}') INTO ids
    FROM jsonb_array_elements_text(NEW.data->'results') v;
  SELECT count(*), count(DISTINCT r.job_id), min(r.job_id::text)::uuid,
         bool_or(r.check = 'rest_readback' AND r.result = 'pass'),
         bool_or(r.check = 'public_url' AND r.result = 'pass'),
         bool_or(r.result = 'fail')
    INTO cited, jobs_cited, job, rest_pass, public_pass, any_fail
    FROM verification_results r
    WHERE r.id = ANY(ids) AND r.action_id = NEW.action_id AND r.org_id = NEW.org_id
      AND r.job_id IS NOT NULL;
  ok := cited > 0 AND cited = cardinality(ids) AND jobs_cited = 1
    AND EXISTS (SELECT 1 FROM jobs j WHERE j.id = job AND j.kind = 'verify'
                AND j.action_id = NEW.action_id AND j.org_id = NEW.org_id)
    AND CASE NEW.to_status
      WHEN 'VERIFIED' THEN rest_pass AND public_pass AND NOT any_fail
      WHEN 'FAILED' THEN any_fail
      WHEN 'UNKNOWN' THEN NOT any_fail AND NOT (rest_pass AND public_pass)
      ELSE false END;
  IF ok IS NOT TRUE THEN
    RAISE EXCEPTION 'action %: verification % is not supported by its evidence rows', NEW.action_id, NEW.to_status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER action_events_verification_evidence AFTER INSERT ON "action_events"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_verification_event();
