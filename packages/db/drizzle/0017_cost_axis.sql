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
	CONSTRAINT "cost_events_from_status_known" CHECK ("cost_events"."from_status" IN ('RESERVED', 'PENDING', 'METERED', 'RECONCILED', 'RELEASED')),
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
ALTER TABLE "cost_events" ADD CONSTRAINT "cost_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_events" ADD CONSTRAINT "cost_events_operation_id_model_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."model_operations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_reservations" ADD CONSTRAINT "cost_reservations_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_reservations" ADD CONSTRAINT "cost_reservations_budget_id_budgets_id_fk" FOREIGN KEY ("budget_id") REFERENCES "public"."budgets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_reservations" ADD CONSTRAINT "cost_reservations_operation_id_model_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."model_operations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_operations" ADD CONSTRAINT "model_operations_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_operations" ADD CONSTRAINT "model_operations_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflows"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_operations" ADD CONSTRAINT "model_operations_price_version_id_price_versions_id_fk" FOREIGN KEY ("price_version_id") REFERENCES "public"."price_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cost_reservations_budget_idx" ON "cost_reservations" USING btree ("budget_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "model_operations_provider_request_key" ON "model_operations" USING btree ("provider","provider_request_id") WHERE "model_operations"."provider_request_id" IS NOT NULL;--> statement-breakpoint
-- LEV-004b-1b (ADR-001 §4, ADR-004a §2). Tenant tables: the app inserts; status columns change
-- only through cost_events (no UPDATE grant), and only by the SECURITY DEFINER trigger below.
GRANT SELECT, INSERT ON model_operations, cost_reservations, cost_events TO levyrail_app;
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
CREATE TRIGGER model_operations_same_org BEFORE INSERT ON "model_operations"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('workflow_id:workflows');
--> statement-breakpoint
CREATE TRIGGER cost_reservations_same_org BEFORE INSERT ON "cost_reservations"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('budget_id:budgets', 'operation_id:model_operations');
--> statement-breakpoint
CREATE TRIGGER cost_events_append_only BEFORE UPDATE OR DELETE ON "cost_events"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER cost_events_no_truncate BEFORE TRUNCATE ON "cost_events"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- New rows start RESERVED. An operation's model must be its price version's model; a
-- reservation is in its budget's currency, which must be the price version's currency.
CREATE OR REPLACE FUNCTION check_cost_start() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  pv price_versions%ROWTYPE;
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
    SELECT b.currency INTO budget_currency FROM budgets b WHERE b.id = NEW.budget_id;
    SELECT p.* INTO pv FROM model_operations o JOIN price_versions p ON p.id = o.price_version_id
      WHERE o.id = NEW.operation_id;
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
-- The cost axis (ADR-004a §2). Inserting an event checks from_status against the reservation
-- under a row lock, checks the transition, numbers it, and applies it to the reservation and the
-- operation. RELEASED has no way out, and released_at is set once. PENDING → RELEASED only with
-- reason 'provider_rejected' (the provider proved nothing was processed, spec §4).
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
  -- IS NOT TRUE: a NULL anywhere (e.g. no reason) refuses instead of slipping through.
  IF ((r.status = 'RESERVED' AND NEW.to_status IN ('PENDING', 'RELEASED'))
       OR (r.status = 'PENDING' AND NEW.to_status = 'METERED')
       OR (r.status = 'PENDING' AND NEW.to_status = 'RELEASED'
           AND NEW.reason IS NOT DISTINCT FROM 'provider_rejected')
       OR (r.status = 'METERED' AND NEW.to_status = 'RECONCILED')) IS NOT TRUE THEN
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
