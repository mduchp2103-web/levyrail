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
	CONSTRAINT "budgets_block_reason" CHECK (("budgets"."blocked_at" IS NULL) = ("budgets"."blocked_reason" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "cost_entries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"budget_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount_micros" numeric NOT NULL,
	"price_version_id" text,
	"basis" text NOT NULL,
	"source_ref" text NOT NULL,
	"level" text,
	"occurred_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cost_entries_operation_kind_source_key" UNIQUE("operation_id","kind","source_ref"),
	CONSTRAINT "cost_entries_kind_known" CHECK ("cost_entries"."kind" IN ('metered', 'reconciled', 'adjustment', 'overage')),
	CONSTRAINT "cost_entries_basis_known" CHECK ("cost_entries"."basis" IN ('provider_usage', 'provider_billing', 'operator')),
	CONSTRAINT "cost_entries_amount_micros_integer" CHECK ("cost_entries"."amount_micros" = trunc("cost_entries"."amount_micros")),
	CONSTRAINT "cost_entries_sign" CHECK ("cost_entries"."kind" = 'adjustment' OR "cost_entries"."amount_micros" >= 0),
	CONSTRAINT "cost_entries_basis_by_kind" CHECK (("cost_entries"."kind" <> 'reconciled' OR ("cost_entries"."basis" = 'provider_billing' AND "cost_entries"."level" IS NOT NULL))
        AND ("cost_entries"."kind" <> 'metered' OR "cost_entries"."basis" = 'provider_usage'))
);
--> statement-breakpoint
CREATE TABLE "cost_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"seq" integer DEFAULT 0 NOT NULL,
	"from_status" text NOT NULL,
	"to_status" text NOT NULL,
	"reason" text,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cost_events_operation_seq_key" UNIQUE("operation_id","seq"),
	CONSTRAINT "cost_events_to_status_known" CHECK ("cost_events"."to_status" IN ('RESERVED', 'PENDING', 'METERED', 'RECONCILED', 'RELEASED'))
);
--> statement-breakpoint
CREATE TABLE "cost_reservations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"budget_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"amount_micros" numeric NOT NULL,
	"status" text DEFAULT 'RESERVED' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"released_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cost_reservations_operation_id_unique" UNIQUE("operation_id"),
	CONSTRAINT "cost_reservations_amount_micros_integer" CHECK ("cost_reservations"."amount_micros" = trunc("cost_reservations"."amount_micros")),
	CONSTRAINT "cost_reservations_amount_nonnegative" CHECK ("cost_reservations"."amount_micros" >= 0),
	CONSTRAINT "cost_reservations_status_known" CHECK ("cost_reservations"."status" IN ('RESERVED', 'PENDING', 'METERED', 'RECONCILED', 'RELEASED')),
	CONSTRAINT "cost_reservations_released" CHECK (("cost_reservations"."status" = 'RELEASED') = ("cost_reservations"."released_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "model_operations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"workflow_id" uuid NOT NULL,
	"kind" text DEFAULT 'generate' NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"price_version_id" text NOT NULL,
	"input_tokens" integer NOT NULL,
	"max_output_tokens" integer NOT NULL,
	"cost_cap_micros" numeric NOT NULL,
	"provider_request_id" text,
	"cost_status" text DEFAULT 'RESERVED' NOT NULL,
	"over_estimate" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_operations_workflow_kind_key" UNIQUE("workflow_id","kind"),
	CONSTRAINT "model_operations_kind_known" CHECK ("model_operations"."kind" IN ('generate')),
	CONSTRAINT "model_operations_cost_status_known" CHECK ("model_operations"."cost_status" IN ('RESERVED', 'PENDING', 'METERED', 'RECONCILED', 'RELEASED')),
	CONSTRAINT "model_operations_cost_cap_micros_integer" CHECK ("model_operations"."cost_cap_micros" = trunc("model_operations"."cost_cap_micros")),
	CONSTRAINT "model_operations_sizes" CHECK ("model_operations"."input_tokens" >= 0 AND "model_operations"."max_output_tokens" > 0 AND "model_operations"."cost_cap_micros" >= 0)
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
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "usage_records" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"provider_request_id" text NOT NULL,
	"input_tokens" integer NOT NULL,
	"output_tokens" integer NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "usage_records_provider_request_key" UNIQUE("provider","provider_request_id"),
	CONSTRAINT "usage_records_tokens" CHECK ("usage_records"."input_tokens" >= 0 AND "usage_records"."output_tokens" >= 0)
);
--> statement-breakpoint
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_entries" ADD CONSTRAINT "cost_entries_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_entries" ADD CONSTRAINT "cost_entries_budget_id_budgets_id_fk" FOREIGN KEY ("budget_id") REFERENCES "public"."budgets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_entries" ADD CONSTRAINT "cost_entries_operation_id_model_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."model_operations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_entries" ADD CONSTRAINT "cost_entries_price_version_id_price_versions_id_fk" FOREIGN KEY ("price_version_id") REFERENCES "public"."price_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_events" ADD CONSTRAINT "cost_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_events" ADD CONSTRAINT "cost_events_operation_id_model_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."model_operations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_reservations" ADD CONSTRAINT "cost_reservations_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_reservations" ADD CONSTRAINT "cost_reservations_budget_id_budgets_id_fk" FOREIGN KEY ("budget_id") REFERENCES "public"."budgets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_reservations" ADD CONSTRAINT "cost_reservations_operation_id_model_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."model_operations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_operations" ADD CONSTRAINT "model_operations_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_operations" ADD CONSTRAINT "model_operations_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflows"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_operations" ADD CONSTRAINT "model_operations_price_version_id_price_versions_id_fk" FOREIGN KEY ("price_version_id") REFERENCES "public"."price_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "price_tiers" ADD CONSTRAINT "price_tiers_price_version_id_price_versions_id_fk" FOREIGN KEY ("price_version_id") REFERENCES "public"."price_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_records" ADD CONSTRAINT "usage_records_operation_id_model_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."model_operations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cost_entries_budget_idx" ON "cost_entries" USING btree ("budget_id","occurred_at");--> statement-breakpoint
CREATE INDEX "cost_reservations_budget_idx" ON "cost_reservations" USING btree ("budget_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "model_operations_provider_request_key" ON "model_operations" USING btree ("provider","provider_request_id") WHERE "model_operations"."provider_request_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "price_tiers_one_unbounded" ON "price_tiers" USING btree ("price_version_id") WHERE "price_tiers"."max_prompt_tokens" IS NULL;--> statement-breakpoint
-- LEV-004b (ADR-004, ADR-004a). Price tables: reference data, readable by the app, never changed.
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
-- Tenant tables. Budgets are created and unblocked by the operator role only; the app reads them.
GRANT SELECT ON budgets TO levyrail_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON model_operations, cost_reservations, cost_events, usage_records, cost_entries TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "budgets" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY budgets_tenant ON "budgets" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
ALTER TABLE "model_operations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY model_operations_tenant ON "model_operations" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
ALTER TABLE "cost_reservations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY cost_reservations_tenant ON "cost_reservations" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
ALTER TABLE "cost_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY cost_events_tenant ON "cost_events" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
ALTER TABLE "usage_records" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY usage_records_tenant ON "usage_records" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
ALTER TABLE "cost_entries" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY cost_entries_tenant ON "cost_entries" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
-- Every parent reference in the same org (CLAUDE.md rule 2).
CREATE TRIGGER model_operations_same_org BEFORE INSERT ON "model_operations"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('workflow_id:workflows');
--> statement-breakpoint
CREATE TRIGGER cost_reservations_same_org BEFORE INSERT ON "cost_reservations"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('budget_id:budgets', 'operation_id:model_operations');
--> statement-breakpoint
CREATE TRIGGER usage_records_same_org BEFORE INSERT ON "usage_records"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('operation_id:model_operations');
--> statement-breakpoint
CREATE TRIGGER cost_entries_same_org BEFORE INSERT ON "cost_entries"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('budget_id:budgets', 'operation_id:model_operations');
--> statement-breakpoint
-- Append-only logs.
CREATE TRIGGER cost_events_append_only BEFORE UPDATE OR DELETE ON "cost_events"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER cost_events_no_truncate BEFORE TRUNCATE ON "cost_events"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER usage_records_append_only BEFORE UPDATE OR DELETE ON "usage_records"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER usage_records_no_truncate BEFORE TRUNCATE ON "usage_records"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER cost_entries_append_only BEFORE UPDATE OR DELETE ON "cost_entries"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER cost_entries_no_truncate BEFORE TRUNCATE ON "cost_entries"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- New operations and reservations start RESERVED; a reservation is in the budget's currency.
CREATE OR REPLACE FUNCTION check_cost_start() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_TABLE_NAME = 'model_operations' THEN
    IF NEW.cost_status <> 'RESERVED' OR NEW.over_estimate OR NEW.provider_request_id IS NOT NULL THEN
      RAISE EXCEPTION 'model_operations: a new operation starts RESERVED, without a request id'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.status <> 'RESERVED' OR NEW.released_at IS NOT NULL THEN
    RAISE EXCEPTION 'cost_reservations: a new reservation starts RESERVED'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER model_operations_start BEFORE INSERT ON "model_operations"
  FOR EACH ROW EXECUTE FUNCTION check_cost_start();
--> statement-breakpoint
CREATE TRIGGER cost_reservations_start BEFORE INSERT ON "cost_reservations"
  FOR EACH ROW EXECUTE FUNCTION check_cost_start();
--> statement-breakpoint
-- The cost axis (ADR-004a §2). Inserting an event checks from_status against the reservation
-- under a row lock, checks the transition, numbers it, and applies it to the reservation and the
-- operation. RELEASED has no way out, and released_at is set once.
CREATE OR REPLACE FUNCTION apply_cost_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE r cost_reservations%ROWTYPE;
BEGIN
  SELECT * INTO r FROM cost_reservations WHERE operation_id = NEW.operation_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'cost event: operation % has no reservation', NEW.operation_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF r.org_id IS DISTINCT FROM NEW.org_id THEN PERFORM reject_cross_org('operation_id'); END IF;
  IF NEW.from_status IS DISTINCT FROM r.status THEN
    RAISE EXCEPTION 'cost event: operation % is %, not %', NEW.operation_id, r.status, NEW.from_status
      USING ERRCODE = 'serialization_failure';
  END IF;
  IF NOT ((r.status = 'RESERVED' AND NEW.to_status IN ('PENDING', 'RELEASED'))
       OR (r.status = 'PENDING' AND NEW.to_status IN ('METERED', 'RELEASED'))
       OR (r.status = 'METERED' AND NEW.to_status = 'RECONCILED')) THEN
    RAISE EXCEPTION 'cost event: % → % is not allowed', r.status, NEW.to_status
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.seq := coalesce((SELECT max(seq) FROM cost_events WHERE operation_id = NEW.operation_id), 0) + 1;
  UPDATE cost_reservations SET
    status = NEW.to_status,
    released_at = CASE WHEN NEW.to_status = 'RELEASED' THEN NEW.occurred_at ELSE NULL END
  WHERE id = r.id AND released_at IS NULL;
  UPDATE model_operations SET cost_status = NEW.to_status WHERE id = NEW.operation_id;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER cost_events_apply BEFORE INSERT ON "cost_events"
  FOR EACH ROW EXECUTE FUNCTION apply_cost_event();
