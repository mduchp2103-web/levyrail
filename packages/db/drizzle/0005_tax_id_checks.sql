CREATE TABLE "tax_id_checks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"party_tax_id_id" uuid NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"service" text NOT NULL,
	"result" text NOT NULL,
	"consultation_ref" text,
	"requester_tax_id" text NOT NULL,
	"trader_name" text,
	"trader_address" text,
	"raw_response" jsonb NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tax_id_checks_service_known" CHECK ("tax_id_checks"."service" IN ('vies')),
	CONSTRAINT "tax_id_checks_result_known" CHECK ("tax_id_checks"."result" IN ('valid', 'invalid', 'unavailable'))
);
--> statement-breakpoint
ALTER TABLE "tax_id_checks" ADD CONSTRAINT "tax_id_checks_party_tax_id_id_party_tax_ids_id_fk" FOREIGN KEY ("party_tax_id_id") REFERENCES "public"."party_tax_ids"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tax_id_checks_party_tax_id_idx" ON "tax_id_checks" USING btree ("party_tax_id_id","checked_at");
--> statement-breakpoint
-- Evidence of a tax-id consultation: the application may read and add rows, never change them.
GRANT SELECT, INSERT ON "tax_id_checks" TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "tax_id_checks" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Tenant isolation through the parent: a check is visible only if its party_tax_ids row is,
-- which in turn is visible only if its party is (same pattern as the other child tables).
CREATE POLICY tax_id_checks_tenant ON "tax_id_checks" TO levyrail_app
  USING (EXISTS (SELECT 1 FROM party_tax_ids p WHERE p.id = party_tax_id_id))
  WITH CHECK (EXISTS (SELECT 1 FROM party_tax_ids p WHERE p.id = party_tax_id_id));
--> statement-breakpoint
CREATE TRIGGER tax_id_checks_append_only BEFORE UPDATE OR DELETE ON "tax_id_checks"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER tax_id_checks_append_only_truncate BEFORE TRUNCATE ON "tax_id_checks"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
