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
	CONSTRAINT "model_operations_sizes" CHECK ("model_operations"."max_input_tokens" > 0 AND "model_operations"."max_output_tokens" > 0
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
-- New rows start RESERVED, stamped with the transaction time (never the caller's). An operation's
-- provider and model are those of the price version current at insert, and its cap covers at
-- least its token limits at that version's prices. A reservation holds exactly the operation's
-- cap, in its budget's currency (the price currency), and is the reserve step of spec §3: it locks
-- the budget row, refuses a blocked budget, and admits the cap only if spent + held + cap ≤ limit.
-- Triggers fire in name order: *_same_org runs before *_start, so a foreign reference is refused
-- before anything here could read (and reveal) another tenant's row.
CREATE OR REPLACE FUNCTION check_cost_start() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  pv price_versions%ROWTYPE;
  tier price_tiers%ROWTYPE;
  op model_operations%ROWTYPE;
  b budgets%ROWTYPE;
  spent numeric;
  held numeric;
BEGIN
  NEW.created_at := now();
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
    IF (pv.effective_from <= now()) IS NOT TRUE OR EXISTS (
         SELECT 1 FROM price_versions n WHERE n.provider = pv.provider AND n.model = pv.model
           AND n.effective_from > pv.effective_from AND n.effective_from <= now()) THEN
      RAISE EXCEPTION 'model_operations: the price version is not the current one'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT * INTO tier FROM price_tiers
      WHERE price_version_id = pv.id
        AND (max_prompt_tokens IS NULL OR max_prompt_tokens >= NEW.max_input_tokens)
      ORDER BY max_prompt_tokens NULLS LAST LIMIT 1;
    IF (NEW.cost_cap_micros >= ceil((NEW.max_input_tokens * tier.input_micros_per_mtok
          + NEW.max_output_tokens * tier.output_micros_per_mtok) / 1000000)) IS NOT TRUE THEN
      RAISE EXCEPTION 'model_operations: the cap is below the price of its token limits'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF NEW.status <> 'RESERVED' OR NEW.released_at IS NOT NULL THEN
      RAISE EXCEPTION 'cost_reservations: a new reservation starts RESERVED'
        USING ERRCODE = 'check_violation';
    END IF;
    IF (NEW.expires_at > now()) IS NOT TRUE THEN
      RAISE EXCEPTION 'cost_reservations: a new reservation expires in the future'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT * INTO op FROM model_operations WHERE id = NEW.operation_id;
    IF NEW.amount_micros IS DISTINCT FROM op.cost_cap_micros THEN
      RAISE EXCEPTION 'cost_reservations: a reservation holds exactly the operation''s cap'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT * INTO b FROM budgets WHERE id = NEW.budget_id FOR UPDATE;
    SELECT * INTO pv FROM price_versions WHERE id = op.price_version_id;
    IF b.currency IS DISTINCT FROM pv.currency THEN
      RAISE EXCEPTION 'cost_reservations: the budget currency differs from the price currency'
        USING ERRCODE = 'check_violation';
    END IF;
    IF b.blocked_at IS NOT NULL THEN
      RAISE EXCEPTION 'budget_blocked: the budget is blocked (%)', b.blocked_reason
        USING ERRCODE = 'check_violation';
    END IF;
    -- spent: until cost entries exist, the full cap of every METERED or RECONCILED reservation
    -- of this month (UTC) — an upper bound of the real spend, never below it.
    -- held: RESERVED before expiry, and every PENDING one (spec §3, §4.3).
    SELECT
      coalesce(sum(amount_micros) FILTER (WHERE status IN ('METERED', 'RECONCILED')
        AND created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'), 0),
      coalesce(sum(amount_micros) FILTER (WHERE (status = 'RESERVED' AND expires_at > now())
        OR status = 'PENDING'), 0)
      INTO spent, held
      FROM cost_reservations WHERE budget_id = b.id;
    IF (spent + held + NEW.amount_micros <= b.limit_micros) IS NOT TRUE THEN
      RAISE EXCEPTION 'budget_exceeded: spent % + held % + cap % > limit %',
        spent, held, NEW.amount_micros, b.limit_micros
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
-- may change the status columns, from inside that trigger (depth > 1), for the event's operation
-- and to its status (levyrail.cost_apply = '<operation_id>:<to_status>'; set_config alone cannot
-- forge it, a direct UPDATE runs at depth 1), and nothing else ever changes, even for the owner role.
CREATE OR REPLACE FUNCTION guard_cost_rows() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mutable text[];
  op uuid;
  next_status text;
BEGIN
  mutable := CASE TG_TABLE_NAME WHEN 'cost_reservations' THEN ARRAY['status', 'released_at']
                                ELSE ARRAY['cost_status'] END;
  IF TG_OP = 'UPDATE' THEN
    op := CASE TG_TABLE_NAME WHEN 'cost_reservations' THEN (to_jsonb(OLD)->>'operation_id')::uuid
                             ELSE (to_jsonb(OLD)->>'id')::uuid END;
    next_status := coalesce(to_jsonb(NEW)->>'status', to_jsonb(NEW)->>'cost_status');
  END IF;
  IF TG_OP <> 'UPDATE' OR pg_trigger_depth() < 2
     OR current_setting('levyrail.cost_apply', true) IS DISTINCT FROM op::text || ':' || next_status
     OR (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable)
     -- RELEASED is final; released_at is set once (as closed_at in guard_actions, 0013).
     OR to_jsonb(OLD)->>'status' = 'RELEASED' OR to_jsonb(OLD)->>'cost_status' = 'RELEASED' THEN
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
