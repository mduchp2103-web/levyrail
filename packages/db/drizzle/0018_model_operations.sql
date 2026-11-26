CREATE TABLE "model_limits" (
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"context_window_tokens" integer NOT NULL,
	"max_output_tokens" integer NOT NULL,
	"source_url" text NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_limits_provider_model_pk" PRIMARY KEY("provider","model"),
	CONSTRAINT "model_limits_positive" CHECK ("model_limits"."context_window_tokens" > 0 AND "model_limits"."max_output_tokens" > 0),
	CONSTRAINT "model_limits_source_https" CHECK ("model_limits"."source_url" LIKE 'https://%')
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
ALTER TABLE "model_operations" ADD CONSTRAINT "model_operations_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_operations" ADD CONSTRAINT "model_operations_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflows"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_operations" ADD CONSTRAINT "model_operations_price_version_id_price_versions_id_fk" FOREIGN KEY ("price_version_id") REFERENCES "public"."price_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "model_operations_provider_request_key" ON "model_operations" USING btree ("provider","provider_request_id") WHERE "model_operations"."provider_request_id" IS NOT NULL;
--> statement-breakpoint
-- LEV-004b-1b (ADR-001 §4, ADR-004a §2, §6). Model limits are reference data (as price_versions,
-- 0016): written only by migrations, append-only. The app reads
-- operations; it gets INSERT only together with reservations and the reserve step (0019), so no
-- operation can exist without a hold on any path.
GRANT SELECT ON model_limits, model_operations TO levyrail_app;
--> statement-breakpoint
CREATE TRIGGER model_limits_append_only BEFORE UPDATE OR DELETE ON "model_limits"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER model_limits_no_truncate BEFORE TRUNCATE ON "model_limits"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- The documented bound of ADR-004a §6 (docs/lev-004/spec.md §1.1, packages/model-gateway
-- HAIKU_5_5_LIMITS): the API refuses input above the context window before any processing.
INSERT INTO model_limits (provider, model, context_window_tokens, max_output_tokens, source_url, checked_at)
VALUES ('anthropic', 'claude-haiku-5-5', 1000000, 128000,
        'https://platform.claude.com/docs/en/build-with-claude/context-windows', '2026-11-26T00:00:00Z');
--> statement-breakpoint
ALTER TABLE "model_operations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY model_operations_tenant ON "model_operations" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER model_operations_same_org BEFORE INSERT ON "model_operations"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('workflow_id:workflows');
--> statement-breakpoint
-- A new operation starts RESERVED, stamped with the transaction time (never the caller's). Its
-- provider and model are those of the price version current at insert. Its cap covers the
-- documented ceiling (ADR-004a §6), never a smaller caller-supplied bound: max_input_tokens is at
-- least the model's context window, max_output_tokens at most the model's output limit, and the
-- cap at least both at the tier that input falls in (Haiku, max_tokens 4 000: 510 000 micro-USD).
-- Triggers fire in name order: *_same_org runs before *_start, so a foreign workflow is refused
-- before anything here could read it.
CREATE OR REPLACE FUNCTION check_operation_start() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  pv price_versions%ROWTYPE;
  lim model_limits%ROWTYPE;
  tier price_tiers%ROWTYPE;
BEGIN
  NEW.created_at := now();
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
  SELECT * INTO lim FROM model_limits WHERE provider = NEW.provider AND model = NEW.model;
  IF (NEW.max_input_tokens >= lim.context_window_tokens
      AND NEW.max_output_tokens <= lim.max_output_tokens) IS NOT TRUE THEN
    RAISE EXCEPTION 'model_operations: the limits are not the documented ceiling of the model'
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
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER model_operations_start BEFORE INSERT ON "model_operations"
  FOR EACH ROW EXECUTE FUNCTION check_operation_start();
--> statement-breakpoint
-- Guards (as guard_actions in 0013): rows are never deleted; only the cost-event trigger (0020)
-- may change the status columns, from inside that trigger (depth > 1), for the event's operation
-- and to its status (levyrail.cost_apply = '<operation_id>:<to_status>'; set_config alone cannot
-- forge it, a direct UPDATE runs at depth 1), and nothing else ever changes, even for the owner.
-- The same function guards cost_reservations (0019).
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
CREATE TRIGGER model_operations_guard BEFORE UPDATE OR DELETE ON "model_operations"
  FOR EACH ROW EXECUTE FUNCTION guard_cost_rows();
--> statement-breakpoint
CREATE TRIGGER model_operations_no_truncate BEFORE TRUNCATE ON "model_operations"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
