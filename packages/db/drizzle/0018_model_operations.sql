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
	CONSTRAINT "cost_reservations_amount_nonnegative" CHECK ("cost_reservations"."amount_micros" >= 0 AND "cost_reservations"."amount_micros" < 'Infinity'),
	CONSTRAINT "cost_reservations_status_known" CHECK ("cost_reservations"."status" IN ('RESERVED', 'PENDING', 'METERED', 'RECONCILED', 'RELEASED')),
	CONSTRAINT "cost_reservations_released" CHECK (("cost_reservations"."status" = 'RELEASED') = ("cost_reservations"."released_at" IS NOT NULL)),
	CONSTRAINT "cost_reservations_times" CHECK ("cost_reservations"."expires_at" > "cost_reservations"."created_at" AND "cost_reservations"."expires_at" < 'infinity'
        AND ("cost_reservations"."released_at" IS NULL OR "cost_reservations"."released_at" >= "cost_reservations"."created_at"))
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
	"max_input_tokens" integer NOT NULL,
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
	CONSTRAINT "model_operations_sizes" CHECK ("model_operations"."max_input_tokens" >= 0 AND "model_operations"."max_output_tokens" > 0
        AND "model_operations"."cost_cap_micros" > 0 AND "model_operations"."cost_cap_micros" < 'Infinity')
);
--> statement-breakpoint
ALTER TABLE "cost_reservations" ADD CONSTRAINT "cost_reservations_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_reservations" ADD CONSTRAINT "cost_reservations_budget_id_budgets_id_fk" FOREIGN KEY ("budget_id") REFERENCES "public"."budgets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_reservations" ADD CONSTRAINT "cost_reservations_operation_id_model_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."model_operations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_operations" ADD CONSTRAINT "model_operations_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_operations" ADD CONSTRAINT "model_operations_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflows"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_operations" ADD CONSTRAINT "model_operations_price_version_id_price_versions_id_fk" FOREIGN KEY ("price_version_id") REFERENCES "public"."price_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cost_reservations_budget_idx" ON "cost_reservations" USING btree ("budget_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "model_operations_provider_request_key" ON "model_operations" USING btree ("provider","provider_request_id") WHERE "model_operations"."provider_request_id" IS NOT NULL;
--> statement-breakpoint
-- LEV-004b-1b (ADR-001 §4, ADR-004a §2). The app reads these tables and inserts operations and
-- reservations; it never updates or deletes anything. Status changes come with cost_events (0019),
-- through the guarded SECURITY DEFINER functions of LEV-004b-2/-3.
GRANT SELECT, INSERT ON model_operations, cost_reservations TO levyrail_app;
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
CREATE TRIGGER model_operations_same_org BEFORE INSERT ON "model_operations"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('workflow_id:workflows');
--> statement-breakpoint
CREATE TRIGGER cost_reservations_same_org BEFORE INSERT ON "cost_reservations"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('budget_id:budgets', 'operation_id:model_operations');
--> statement-breakpoint
-- New rows start RESERVED. An operation's provider and model are its price version's; a
-- reservation holds exactly the operation's cap, in its budget's currency, which is the price
-- currency.
CREATE OR REPLACE FUNCTION check_cost_start() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  pv price_versions%ROWTYPE;
  op model_operations%ROWTYPE;
  budget_currency text;
BEGIN
  IF TG_TABLE_NAME = 'model_operations' THEN
    IF NEW.cost_status <> 'RESERVED' OR NEW.over_estimate OR NEW.provider_request_id IS NOT NULL THEN
      RAISE EXCEPTION 'model_operations: a new operation starts RESERVED, without a request id'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT * INTO pv FROM price_versions WHERE id = NEW.price_version_id;
    IF pv.model IS DISTINCT FROM NEW.model OR pv.provider IS DISTINCT FROM NEW.provider THEN
      RAISE EXCEPTION 'model_operations: the price version is for another provider or model'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF NEW.status <> 'RESERVED' OR NEW.released_at IS NOT NULL THEN
      RAISE EXCEPTION 'cost_reservations: a new reservation starts RESERVED'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT * INTO op FROM model_operations WHERE id = NEW.operation_id;
    IF NEW.amount_micros IS DISTINCT FROM op.cost_cap_micros THEN
      RAISE EXCEPTION 'cost_reservations: a reservation holds exactly the operation''s cap'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT b.currency INTO budget_currency FROM budgets b WHERE b.id = NEW.budget_id;
    SELECT * INTO pv FROM price_versions WHERE id = op.price_version_id;
    IF budget_currency IS DISTINCT FROM pv.currency THEN
      RAISE EXCEPTION 'cost_reservations: the budget currency differs from the price currency'
        USING ERRCODE = 'check_violation';
    END IF;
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
-- An operation never exists without its reservation (checked at commit): a receipt can never
-- show a hold that does not exist.
CREATE OR REPLACE FUNCTION check_operation_reserved() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM cost_reservations WHERE operation_id = NEW.id) THEN
    RAISE EXCEPTION 'model_operations: operation % has no reservation', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER model_operations_reserved AFTER INSERT ON "model_operations"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_operation_reserved();
--> statement-breakpoint
-- Guards (as guard_actions in 0013): rows are never deleted; only the cost-event trigger (0019)
-- may change the status columns, and nothing else ever changes, even for the owner role.
CREATE OR REPLACE FUNCTION guard_cost_rows() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE mutable text[];
BEGIN
  mutable := CASE TG_TABLE_NAME WHEN 'cost_reservations' THEN ARRAY['status', 'released_at']
                                ELSE ARRAY['cost_status'] END;
  IF TG_OP <> 'UPDATE' OR current_setting('levyrail.cost_apply', true) IS DISTINCT FROM 'on'
     OR (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION '%: changes only through cost_events', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER cost_reservations_guard BEFORE UPDATE OR DELETE ON "cost_reservations"
  FOR EACH ROW EXECUTE FUNCTION guard_cost_rows();
--> statement-breakpoint
CREATE TRIGGER model_operations_guard BEFORE UPDATE OR DELETE ON "model_operations"
  FOR EACH ROW EXECUTE FUNCTION guard_cost_rows();
--> statement-breakpoint
CREATE TRIGGER cost_reservations_no_truncate BEFORE TRUNCATE ON "cost_reservations"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER model_operations_no_truncate BEFORE TRUNCATE ON "model_operations"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
