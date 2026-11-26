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
ALTER TABLE "cost_events" ADD CONSTRAINT "cost_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_events" ADD CONSTRAINT "cost_events_operation_id_model_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."model_operations"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- LEV-004b-1c (ADR-004a §2). The app reads cost events and never inserts them: the cost axis moves
-- only through the guarded SECURITY DEFINER functions of LEV-004b-2/-3.
GRANT SELECT ON cost_events TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "cost_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY cost_events_tenant ON "cost_events" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER cost_events_append_only BEFORE UPDATE OR DELETE ON "cost_events"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER cost_events_no_truncate BEFORE TRUNCATE ON "cost_events"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- The cost axis (ADR-004a §2). Inserting an event locks the budget (shared) and then the
-- reservation (the same order the reserve path uses), checks from_status, the transition and its
-- conditions, numbers it, and applies it. seq, recorded_at and released_at come from the database;
-- occurred_at is the caller's account of when it happened. Expiry is checked on the wall clock
-- (clock_timestamp), after the locks: a transaction begun before expiry cannot revive the hold.
-- The budget is locked FOR UPDATE (as the reserve step does), so release-then-reserve in one
-- transaction never upgrades a shared lock (no deadlock).
--   RESERVED → PENDING   only before expires_at and while the budget is not blocked;
--   RESERVED → RELEASED  with a reason;
--   PENDING  → METERED   (its ledger evidence is checked once cost entries exist);
--   PENDING  → RELEASED  only with reason 'provider_rejected' and the rejection recorded in
--                        data (http_status of a documented pre-processing rejection, error_class);
--   METERED  → RECONCILED.
-- RELEASED has no way out; released_at is set once.
CREATE OR REPLACE FUNCTION apply_cost_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  r cost_reservations%ROWTYPE;
  b budgets%ROWTYPE;
  ok boolean;
BEGIN
  SELECT bu.* INTO b FROM budgets bu JOIN cost_reservations cr ON cr.budget_id = bu.id
    WHERE cr.operation_id = NEW.operation_id AND cr.org_id = NEW.org_id FOR UPDATE OF bu;
  SELECT * INTO r FROM cost_reservations
    WHERE operation_id = NEW.operation_id AND org_id = NEW.org_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'cost event: no reservation for this operation'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.from_status IS DISTINCT FROM r.status THEN
    RAISE EXCEPTION 'cost event: operation % is %, not %', NEW.operation_id, r.status, NEW.from_status
      USING ERRCODE = 'check_violation'; -- not 40001: a stale event is not worth retrying
  END IF;
  -- IS NOT TRUE: a NULL anywhere refuses instead of slipping through.
  ok := (r.status = 'RESERVED' AND NEW.to_status = 'PENDING'
           AND r.expires_at > clock_timestamp() AND b.blocked_at IS NULL)
     OR (r.status = 'RESERVED' AND NEW.to_status = 'RELEASED' AND btrim(coalesce(NEW.reason, '')) <> '')
     OR (r.status = 'PENDING' AND NEW.to_status = 'METERED')
     OR (r.status = 'PENDING' AND NEW.to_status = 'RELEASED'
           AND NEW.reason IS NOT DISTINCT FROM 'provider_rejected'
           AND (NEW.data->>'http_status') IN ('400', '401', '403', '404', '413', '429')
           AND btrim(coalesce(NEW.data->>'error_class', '')) <> '')
     OR (r.status = 'METERED' AND NEW.to_status = 'RECONCILED');
  IF ok IS NOT TRUE THEN
    RAISE EXCEPTION 'cost event: % → % is not allowed here', r.status, NEW.to_status
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.recorded_at := now();
  NEW.seq := coalesce((SELECT max(seq) FROM cost_events WHERE operation_id = NEW.operation_id), 0) + 1;
  PERFORM set_config('levyrail.cost_apply', NEW.operation_id::text || ':' || NEW.to_status, true);
  UPDATE cost_reservations SET
    status = NEW.to_status,
    released_at = CASE WHEN NEW.to_status = 'RELEASED' THEN now() ELSE NULL END
  WHERE id = r.id AND released_at IS NULL;
  UPDATE model_operations SET cost_status = NEW.to_status WHERE id = NEW.operation_id;
  PERFORM set_config('levyrail.cost_apply', '', true);
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER cost_events_apply BEFORE INSERT ON "cost_events"
  FOR EACH ROW EXECUTE FUNCTION apply_cost_event();
