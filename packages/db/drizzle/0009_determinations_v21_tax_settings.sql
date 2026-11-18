-- Brief 11 PR D2. tax_determinations moves to the V2.1 shape. It has no writer yet, so it must be
-- empty: stop rather than reshape rows that something did write.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM tax_determinations) THEN
    RAISE EXCEPTION 'tax_determinations is not empty: migrate its rows by hand before the V2.1 reshape';
  END IF;
END
$$;
--> statement-breakpoint
CREATE TABLE "tax_settings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"jurisdiction" text,
	"value" jsonb NOT NULL,
	"valid_from" timestamp with time zone NOT NULL,
	"valid_to" timestamp with time zone,
	"approved_by" text NOT NULL,
	"reference" text,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tax_settings_kind_known" CHECK ("tax_settings"."kind" IN ('fx_method', 'eu_b2c_destination_election', 'fallback_policy', 'quote_policy')),
	CONSTRAINT "tax_settings_valid_range" CHECK ("tax_settings"."valid_to" IS NULL OR "tax_settings"."valid_to" > "tax_settings"."valid_from"),
	CONSTRAINT "tax_settings_jurisdiction_format" CHECK ("tax_settings"."jurisdiction" IS NULL OR "tax_settings"."jurisdiction" ~ '^[A-Z]{2}(-[A-Z0-9]{1,3})?$')
);
--> statement-breakpoint
ALTER TABLE "tax_determinations" DROP CONSTRAINT "tax_determinations_rule_pack_id_rule_packs_id_fk";
--> statement-breakpoint
ALTER TABLE "tax_determinations" DROP CONSTRAINT "tax_determinations_jurisdiction_code_jurisdictions_code_fk";
--> statement-breakpoint
ALTER TABLE "tax_determinations" ALTER COLUMN "transaction_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "tax_determinations" ALTER COLUMN "rate_num" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "tax_determinations" ALTER COLUMN "rate_den" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "tax_determinations" ALTER COLUMN "tax_num" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "tax_determinations" ALTER COLUMN "tax_den" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "tax_determinations" ALTER COLUMN "status" SET DATA TYPE text;--> statement-breakpoint
ALTER TABLE "tax_determinations" ALTER COLUMN "computed_at" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "org_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "basis" text NOT NULL;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "quote_id" text;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "supply_id" uuid;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "supersedes_id" uuid;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "liability_role" text;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "liable_party_id" uuid;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "jurisdiction" text NOT NULL;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "tax_type" text NOT NULL;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "mechanism" text;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "en16931_category" text;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "exemption_reason_code" text;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "taxable_num" numeric;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "taxable_den" numeric;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "taxable_currency" text;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "tax_currency" text;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "tax_in_tax_currency_num" numeric;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "tax_in_tax_currency_den" numeric;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "fx" jsonb;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "valuation" jsonb;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "facts_snapshot_hash" text;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "obligation_snapshot_id" uuid;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "rule_packs" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "explanation_codes" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "review_reasons" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "rule_refs" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "engine_version" text NOT NULL;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD COLUMN "recorded_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "tax_settings" ADD CONSTRAINT "tax_settings_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tax_settings_lookup_idx" ON "tax_settings" USING btree ("org_id","kind","jurisdiction","valid_from");--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD CONSTRAINT "tax_determinations_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD CONSTRAINT "tax_determinations_quote_id_tax_quotes_quote_id_fk" FOREIGN KEY ("quote_id") REFERENCES "public"."tax_quotes"("quote_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD CONSTRAINT "tax_determinations_supply_id_supplies_id_fk" FOREIGN KEY ("supply_id") REFERENCES "public"."supplies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD CONSTRAINT "tax_determinations_supersedes_id_tax_determinations_id_fk" FOREIGN KEY ("supersedes_id") REFERENCES "public"."tax_determinations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD CONSTRAINT "tax_determinations_liable_party_id_parties_id_fk" FOREIGN KEY ("liable_party_id") REFERENCES "public"."parties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tax_determinations_supply_idx" ON "tax_determinations" USING btree ("supply_id");--> statement-breakpoint
ALTER TABLE "tax_determinations" DROP COLUMN "rule_pack_id";--> statement-breakpoint
ALTER TABLE "tax_determinations" DROP COLUMN "jurisdiction_code";--> statement-breakpoint
ALTER TABLE "tax_determinations" DROP COLUMN "regime";--> statement-breakpoint
ALTER TABLE "tax_determinations" DROP COLUMN "currency";--> statement-breakpoint
ALTER TABLE "tax_determinations" DROP COLUMN "explanation";--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD CONSTRAINT "tax_determinations_supersedes_id_key" UNIQUE("supersedes_id");--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD CONSTRAINT "tax_determinations_basis_known" CHECK ("tax_determinations"."basis" IN ('quote', 'final'));--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD CONSTRAINT "tax_determinations_status_known" CHECK ("tax_determinations"."status" IN ('calculated', 'needs_review', 'pending_validation', 'unsupported'));--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD CONSTRAINT "tax_determinations_mechanism_known" CHECK ("tax_determinations"."mechanism" IS NULL OR "tax_determinations"."mechanism" IN ('standard', 'reduced', 'reverse_charge', 'exempt', 'out_of_scope'));--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD CONSTRAINT "tax_determinations_final_links" CHECK ("tax_determinations"."basis" <> 'final' OR "tax_determinations"."supply_id" IS NOT NULL OR "tax_determinations"."transaction_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD CONSTRAINT "tax_determinations_quote_links" CHECK ("tax_determinations"."basis" <> 'quote' OR "tax_determinations"."quote_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD CONSTRAINT "tax_determinations_amounts_iff_calculated" CHECK (("tax_determinations"."status" = 'calculated') = ("tax_determinations"."rate_num" IS NOT NULL AND "tax_determinations"."rate_den" IS NOT NULL AND "tax_determinations"."taxable_num" IS NOT NULL AND "tax_determinations"."taxable_den" IS NOT NULL AND "tax_determinations"."taxable_currency" IS NOT NULL AND "tax_determinations"."tax_num" IS NOT NULL AND "tax_determinations"."tax_den" IS NOT NULL AND "tax_determinations"."tax_currency" IS NOT NULL AND "tax_determinations"."tax_in_tax_currency_num" IS NOT NULL AND "tax_determinations"."tax_in_tax_currency_den" IS NOT NULL AND "tax_determinations"."mechanism" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD CONSTRAINT "tax_determinations_no_amounts_unless_calculated" CHECK ("tax_determinations"."status" = 'calculated' OR ("tax_determinations"."rate_num" IS NULL AND "tax_determinations"."rate_den" IS NULL AND "tax_determinations"."taxable_num" IS NULL AND "tax_determinations"."taxable_den" IS NULL AND "tax_determinations"."taxable_currency" IS NULL AND "tax_determinations"."tax_num" IS NULL AND "tax_determinations"."tax_den" IS NULL AND "tax_determinations"."tax_currency" IS NULL AND "tax_determinations"."tax_in_tax_currency_num" IS NULL AND "tax_determinations"."tax_in_tax_currency_den" IS NULL));--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD CONSTRAINT "tax_determinations_taxable_num_integer" CHECK ("tax_determinations"."taxable_num" = trunc("tax_determinations"."taxable_num"));--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD CONSTRAINT "tax_determinations_taxable_den_integer" CHECK ("tax_determinations"."taxable_den" = trunc("tax_determinations"."taxable_den"));--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD CONSTRAINT "tax_determinations_taxable_den_positive" CHECK ("tax_determinations"."taxable_den" > 0);--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD CONSTRAINT "tax_determinations_tax_in_tax_currency_num_integer" CHECK ("tax_determinations"."tax_in_tax_currency_num" = trunc("tax_determinations"."tax_in_tax_currency_num"));--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD CONSTRAINT "tax_determinations_tax_in_tax_currency_den_integer" CHECK ("tax_determinations"."tax_in_tax_currency_den" = trunc("tax_determinations"."tax_in_tax_currency_den"));--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD CONSTRAINT "tax_determinations_tax_in_tax_currency_den_positive" CHECK ("tax_determinations"."tax_in_tax_currency_den" > 0);--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD CONSTRAINT "tax_determinations_facts_snapshot_hash_sha256" CHECK ("tax_determinations"."facts_snapshot_hash" IS NULL OR "tax_determinations"."facts_snapshot_hash" ~ '^[0-9a-f]{64}$');

--> statement-breakpoint
-- Tenant isolation now by the determination's own org_id (transaction_id may be null).
DROP POLICY tax_determinations_tenant ON "tax_determinations";
--> statement-breakpoint
CREATE POLICY tax_determinations_tenant ON "tax_determinations" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION check_determination_same_org() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.quote_id IS NOT NULL AND
     (SELECT org_id FROM tax_quotes WHERE quote_id = NEW.quote_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM reject_cross_org('quote_id');
  END IF;
  IF NEW.transaction_id IS NOT NULL AND org_of('transactions', NEW.transaction_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM reject_cross_org('transaction_id');
  END IF;
  IF NEW.supply_id IS NOT NULL AND org_of('supplies', NEW.supply_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM reject_cross_org('supply_id');
  END IF;
  IF NEW.liable_party_id IS NOT NULL AND org_of('parties', NEW.liable_party_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM reject_cross_org('liable_party_id');
  END IF;
  IF NEW.supersedes_id IS NOT NULL AND org_of('tax_determinations', NEW.supersedes_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM reject_cross_org('supersedes_id');
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER tax_determinations_same_org BEFORE INSERT ON "tax_determinations"
  FOR EACH ROW EXECUTE FUNCTION check_determination_same_org();
--> statement-breakpoint
-- Seller tax settings: append-only and bitemporal; a change is a new row.
GRANT SELECT, INSERT ON "tax_settings" TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "tax_settings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tax_settings_tenant ON "tax_settings" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER tax_settings_append_only BEFORE UPDATE OR DELETE ON "tax_settings"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER tax_settings_append_only_truncate BEFORE TRUNCATE ON "tax_settings"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
