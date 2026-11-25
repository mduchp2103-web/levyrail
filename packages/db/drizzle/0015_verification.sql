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
