CREATE TABLE "budgets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"currency" text NOT NULL,
	"limit_micros" numeric NOT NULL,
	"period" text DEFAULT 'month' NOT NULL,
	"blocked_at" timestamp with time zone,
	"blocked_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "budgets_org_currency_period_key" UNIQUE("org_id","currency","period"),
	CONSTRAINT "budgets_limit_micros_integer" CHECK ("budgets"."limit_micros" = trunc("budgets"."limit_micros")),
	CONSTRAINT "budgets_limit_nonnegative" CHECK ("budgets"."limit_micros" >= 0),
	CONSTRAINT "budgets_period_known" CHECK ("budgets"."period" IN ('month')),
	CONSTRAINT "budgets_currency_code" CHECK ("budgets"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "budgets_block_reason" CHECK (("budgets"."blocked_at" IS NULL) = ("budgets"."blocked_reason" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "price_tiers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"price_version_id" text NOT NULL,
	"max_prompt_tokens" integer,
	"input_micros_per_mtok" numeric NOT NULL,
	"output_micros_per_mtok" numeric NOT NULL,
	CONSTRAINT "price_tiers_version_bound_key" UNIQUE("price_version_id","max_prompt_tokens"),
	CONSTRAINT "price_tiers_input_micros_per_mtok_integer" CHECK ("price_tiers"."input_micros_per_mtok" = trunc("price_tiers"."input_micros_per_mtok")),
	CONSTRAINT "price_tiers_output_micros_per_mtok_integer" CHECK ("price_tiers"."output_micros_per_mtok" = trunc("price_tiers"."output_micros_per_mtok")),
	CONSTRAINT "price_tiers_bound_positive" CHECK ("price_tiers"."max_prompt_tokens" IS NULL OR "price_tiers"."max_prompt_tokens" > 0),
	CONSTRAINT "price_tiers_prices_nonnegative" CHECK ("price_tiers"."input_micros_per_mtok" >= 0 AND "price_tiers"."output_micros_per_mtok" >= 0)
);
--> statement-breakpoint
CREATE TABLE "price_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"currency" text NOT NULL,
	"effective_from" timestamp with time zone NOT NULL,
	"source_url" text NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"checked_by" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "price_versions_currency_code" CHECK ("price_versions"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "price_versions_source_https" CHECK ("price_versions"."source_url" LIKE 'https://%')
);
--> statement-breakpoint
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "price_tiers" ADD CONSTRAINT "price_tiers_price_version_id_price_versions_id_fk" FOREIGN KEY ("price_version_id") REFERENCES "public"."price_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "price_tiers_one_unbounded" ON "price_tiers" USING btree ("price_version_id") WHERE "price_tiers"."max_prompt_tokens" IS NULL;--> statement-breakpoint
-- LEV-004b-1a (ADR-004, ADR-004a §1): price versions and their tiers are reference data. The app
-- reads them; nobody changes or deletes a row (a price change is a new version).
GRANT SELECT ON price_versions, price_tiers TO levyrail_app;
--> statement-breakpoint
CREATE TRIGGER price_versions_append_only BEFORE UPDATE OR DELETE ON "price_versions"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER price_versions_no_truncate BEFORE TRUNCATE ON "price_versions"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER price_tiers_append_only BEFORE UPDATE OR DELETE ON "price_tiers"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER price_tiers_no_truncate BEFORE TRUNCATE ON "price_tiers"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- First price version: the founder's values for claude-haiku-5-5 (docs/lev-004/spec.md §1.1,
-- source and date below); the same id as HAIKU_5_5_V1 in packages/model-gateway.
INSERT INTO price_versions (id, provider, model, currency, effective_from, source_url, checked_at, checked_by)
VALUES ('anthropic/claude-haiku-5-5/2026-11-25', 'anthropic', 'claude-haiku-5-5', 'USD',
        '2026-11-25T00:00:00Z', 'https://platform.claude.com/docs/en/about-claude/pricing',
        '2026-11-25T00:00:00Z', 'founder');
--> statement-breakpoint
INSERT INTO price_tiers (id, price_version_id, max_prompt_tokens, input_micros_per_mtok, output_micros_per_mtok)
VALUES ('01938a00-0000-7000-8000-000000000001', 'anthropic/claude-haiku-5-5/2026-11-25', 100000, 100000, 500000),
       ('01938a00-0000-7000-8000-000000000002', 'anthropic/claude-haiku-5-5/2026-11-25', NULL, 500000, 2500000);
--> statement-breakpoint
-- Budgets are operator data (ADR-004a §4): created, changed and unblocked only by the operator
-- (migration/admin) role. The app only reads its own org's budgets.
GRANT SELECT ON budgets TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "budgets" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY budgets_tenant ON "budgets" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
