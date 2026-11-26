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
ALTER TABLE "cost_reservations" ADD CONSTRAINT "cost_reservations_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_reservations" ADD CONSTRAINT "cost_reservations_budget_id_budgets_id_fk" FOREIGN KEY ("budget_id") REFERENCES "public"."budgets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_reservations" ADD CONSTRAINT "cost_reservations_operation_id_model_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."model_operations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cost_reservations_budget_idx" ON "cost_reservations" USING btree ("budget_id","status");--> statement-breakpoint
-- LEV-004b-1b2 (spec §3, ADR-004a §2, §4). The app inserts operations and reservations together
-- (an operation without its hold fails at commit); the reservation insert is the reserve step. The
-- app never updates or deletes either: status changes come with cost_events (0020).
GRANT SELECT, INSERT ON model_operations, cost_reservations TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "cost_reservations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY cost_reservations_tenant ON "cost_reservations" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER cost_reservations_same_org BEFORE INSERT ON "cost_reservations"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('budget_id:budgets', 'operation_id:model_operations');
--> statement-breakpoint
-- Row-level security is checked after BEFORE triggers. So that no trigger reads, locks or writes
-- anything of a tenant the caller cannot see (a budget's state or an operation's cap would leak
-- through the error, and the budget row lock would disturb that tenant), an app session is refused
-- first, with the error row-level security would give (independent review of 0019 at 8b46ac6).
-- An app session runs as levyrail_app (SET ROLE, or a login role that is a member of it without
-- bypassing RLS); the owner and migrations are not app sessions.
CREATE OR REPLACE FUNCTION check_insert_visible() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF (current_setting('role') = 'levyrail_app'
      OR EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname = session_user
                   AND NOT r.rolsuper AND NOT r.rolbypassrls
                   AND pg_has_role(session_user, 'levyrail_app', 'MEMBER')))
     AND app_org_visible(NEW.org_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'new row violates row-level security policy for table "%"', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- "0_visible" sorts before every other trigger name on these tables, so it fires first.
CREATE TRIGGER model_operations_0_visible BEFORE INSERT ON "model_operations"
  FOR EACH ROW EXECUTE FUNCTION check_insert_visible();
--> statement-breakpoint
CREATE TRIGGER cost_reservations_0_visible BEFORE INSERT ON "cost_reservations"
  FOR EACH ROW EXECUTE FUNCTION check_insert_visible();
--> statement-breakpoint
-- The reserve step (spec §3), enforced whoever inserts the reservation. It starts RESERVED, stamped
-- with the transaction time, expiring in the future, and holds exactly its operation's cap in the
-- budget's currency (= the price currency). Under the budget row lock it refuses a blocked budget
-- and admits the cap only if spent + held + cap ≤ limit.
-- Snapshots: the lock alone does not refresh a REPEATABLE READ or SERIALIZABLE snapshot taken
-- before it, so the step also *writes* the budget row (a no-op update). The next reserver then
-- either waits and, in READ COMMITTED, reads every hold committed before it (each statement takes
-- a new snapshot), or, under REPEATABLE READ/SERIALIZABLE, fails with a serialization error
-- instead of reading a stale sum (Codex review of #145 at a8551a1).
-- Triggers fire in name order: *_same_org runs before *_start, so a foreign budget or operation is
-- refused before anything here could read (and reveal) it.
CREATE OR REPLACE FUNCTION check_reservation_start() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  op model_operations%ROWTYPE;
  b budgets%ROWTYPE;
  pv_currency text;
  spent numeric;
  held numeric;
  t timestamptz;
BEGIN
  NEW.created_at := now();
  IF NEW.status <> 'RESERVED' OR NEW.released_at IS NOT NULL THEN
    RAISE EXCEPTION 'cost_reservations: a new reservation starts RESERVED'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO op FROM model_operations WHERE id = NEW.operation_id;
  IF NEW.amount_micros IS DISTINCT FROM op.cost_cap_micros THEN
    RAISE EXCEPTION 'cost_reservations: a reservation holds exactly the operation''s cap'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO b FROM budgets WHERE id = NEW.budget_id FOR UPDATE;
  UPDATE budgets SET limit_micros = limit_micros WHERE id = b.id;
  -- One wall-clock instant, taken after the lock (a lock wait may outlast a short hold): the new
  -- hold must still be live then, and existing holds are counted live as of the same instant
  -- (Codex review at 46453f1).
  t := clock_timestamp();
  IF (NEW.expires_at > t) IS NOT TRUE THEN
    RAISE EXCEPTION 'cost_reservations: a new reservation expires in the future'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT currency INTO pv_currency FROM price_versions WHERE id = op.price_version_id;
  IF b.currency IS DISTINCT FROM pv_currency THEN
    RAISE EXCEPTION 'cost_reservations: the budget currency differs from the price currency'
      USING ERRCODE = 'check_violation';
  END IF;
  IF b.blocked_at IS NOT NULL THEN
    RAISE EXCEPTION 'budget_blocked: the budget is blocked'
      USING ERRCODE = 'check_violation';
  END IF;
  -- spent: METERED and RECONCILED cannot be reached yet (0020 refuses them until LEV-004b-3,
  -- which computes spent from cost entries by the month of their occurred_at, ADR-004a §3).
  -- Until then their full cap counts whatever the month: an upper bound, never below the spend.
  -- held: RESERVED before expiry (wall clock), and every PENDING one: an ambiguous outcome keeps
  -- its full hold after expiry (spec §3, §4.3).
  SELECT
    coalesce(sum(amount_micros) FILTER (WHERE status IN ('METERED', 'RECONCILED')), 0),
    coalesce(sum(amount_micros) FILTER (WHERE (status = 'RESERVED' AND expires_at > t)
      OR status = 'PENDING'), 0)
    INTO spent, held
    FROM cost_reservations WHERE budget_id = b.id;
  IF (spent + held + NEW.amount_micros <= b.limit_micros) IS NOT TRUE THEN
    RAISE EXCEPTION 'budget_exceeded: the hold does not fit the budget'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER cost_reservations_start BEFORE INSERT ON "cost_reservations"
  FOR EACH ROW EXECUTE FUNCTION check_reservation_start();
--> statement-breakpoint
-- An operation never exists without its reservation (checked at commit): a receipt can never
-- show a hold that does not exist, and no operation escapes the reserve step.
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
CREATE TRIGGER cost_reservations_guard BEFORE UPDATE OR DELETE ON "cost_reservations"
  FOR EACH ROW EXECUTE FUNCTION guard_cost_rows();
--> statement-breakpoint
CREATE TRIGGER cost_reservations_no_truncate BEFORE TRUNCATE ON "cost_reservations"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
