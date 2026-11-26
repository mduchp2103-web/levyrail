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
	CONSTRAINT "budgets_limit_nonnegative" CHECK ("budgets"."limit_micros" >= 0 AND "budgets"."limit_micros" < 'Infinity'),
	CONSTRAINT "budgets_period_known" CHECK ("budgets"."period" IN ('month')),
	CONSTRAINT "budgets_currency_code" CHECK ("budgets"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "budgets_block_reason" CHECK (("budgets"."blocked_at" IS NULL) = ("budgets"."blocked_reason" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- LEV-004b-1a2. Budgets are operator data (ADR-004a §4): created, changed and unblocked only by the operator
-- (migration/admin) role. The app only reads its own org's budgets. The two things the runtime
-- must do to a budget — lock it to reserve (spec §3, FOR UPDATE) and block it on an overage
-- (§4.4) — go through SECURITY DEFINER functions in LEV-004b-2/-3, never through a grant.
GRANT SELECT ON budgets TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "budgets" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY budgets_tenant ON "budgets" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
