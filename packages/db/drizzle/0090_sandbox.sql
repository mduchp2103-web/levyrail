-- ADR-014 (F5 §3): the sandbox key and the sandbox action, the tables. A sandbox key is an agent
-- key marked when it is made; its actions carry the mark; their holds go to the org's sandbox
-- budget and never to a real one. The token, report, chat and anomaly functions follow in 0091.
-- The two unique constraints keep their names (0013, 0017); only the column is added.
ALTER TABLE "actions" DROP CONSTRAINT "actions_org_id_agent_id_idempotency_key_key";--> statement-breakpoint
ALTER TABLE "budgets" DROP CONSTRAINT "budgets_org_currency_period_key";--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "sandbox" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "sandbox" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "budgets" ADD COLUMN "sandbox" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_org_id_agent_id_idempotency_key_key" UNIQUE("org_id","agent_id","sandbox","idempotency_key");--> statement-breakpoint
-- Hand-written. Postgres checks the unique indexes of a table in the order they were made, and
-- the route of a managed proposal tells a replay from "this post already has an open action" by
-- which one speaks (actions_one_open_per_post → 409 action_already_open). The key above was
-- made first in 0013 and must stay first, so the other index is made again after it, unchanged.
DROP INDEX "actions_one_open_per_post";--> statement-breakpoint
CREATE UNIQUE INDEX "actions_one_open_per_post" ON "actions" USING btree ("site_id","post_id") WHERE "actions"."closed_at" IS NULL;--> statement-breakpoint
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_org_currency_period_key" UNIQUE("org_id","currency","period","sandbox");--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_sandbox_agent" CHECK (NOT "api_keys"."sandbox" OR "api_keys"."agent_id" IS NOT NULL);
--> statement-breakpoint
-- guard_api_keys (0070) + sandbox: the mark never changes, not even with a revocation.
CREATE OR REPLACE FUNCTION guard_api_keys() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'table % is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF current_setting('levyrail.api_key_revoke', true) IS DISTINCT FROM 'on'
     OR OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
     OR NEW.id <> OLD.id OR NEW.org_id <> OLD.org_id OR NEW.prefix <> OLD.prefix
     OR NEW.secret_hash <> OLD.secret_hash OR NEW.scopes <> OLD.scopes
     OR NEW.created_at <> OLD.created_at
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
     OR NEW.sandbox IS DISTINCT FROM OLD.sandbox
     OR NEW.agent_id IS DISTINCT FROM OLD.agent_id OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id
     OR OLD.revoked_by_user_id IS NOT NULL THEN
    RAISE EXCEPTION 'api_keys: the only allowed change is a revocation through revoke_api_key()'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.revoked_by_user_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.users u WHERE u.id = NEW.revoked_by_user_id AND u.org_id = NEW.org_id) THEN
    RAISE EXCEPTION 'api_keys: the revoker is not a user of the key''s organization'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- budgets: the app only reads them, and the owner functions change the limit and the block. The
-- kind of a budget is fixed for whoever updates it.
CREATE FUNCTION guard_budget_sandbox() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'budgets: sandbox is fixed when the budget is made'
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
CREATE TRIGGER budgets_sandbox_fixed BEFORE UPDATE ON "budgets"
  FOR EACH ROW WHEN (NEW.sandbox IS DISTINCT FROM OLD.sandbox)
  EXECUTE FUNCTION guard_budget_sandbox();
--> statement-breakpoint
-- An action is a sandbox action exactly when its key is a sandbox key (ADR-014 §2.1). An action
-- without a key (older rows, a dashboard session) is a real one. The key is looked up inside the
-- action's org only, so nothing of another tenant is read; actions_same_org_api_key (0037)
-- refuses a foreign key by itself. guard_actions (0024) already refuses any later change of the
-- column: it compares every column but the status ones.
CREATE FUNCTION check_action_sandbox() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.sandbox IS DISTINCT FROM coalesce(
       (SELECT k.sandbox FROM public.api_keys k
         WHERE k.id = NEW.api_key_id AND k.org_id = NEW.org_id), false) THEN
    RAISE EXCEPTION 'actions: sandbox is the flag of the proposing key'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER actions_sandbox_of_key BEFORE INSERT ON "actions"
  FOR EACH ROW EXECUTE FUNCTION check_action_sandbox();
--> statement-breakpoint
-- The guard of ADR-014 §2.2: a reservation's budget is a sandbox budget exactly when the action of
-- its operation is a sandbox action. An operation with no action (a model call) is real. Fires
-- after cost_reservations_0_visible and cost_reservations_same_org (name order), so both rows are
-- the caller's own, and before cost_reservations_start, so a refused hold locks no budget.
CREATE FUNCTION check_reservation_sandbox() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  budget_kind boolean;
  action_kind boolean;
BEGIN
  SELECT b.sandbox INTO budget_kind FROM public.budgets b
   WHERE b.id = NEW.budget_id AND b.org_id = NEW.org_id;
  SELECT coalesce(a.sandbox, false) INTO action_kind
    FROM public.model_operations o LEFT JOIN public.actions a ON a.id = o.action_id
   WHERE o.id = NEW.operation_id AND o.org_id = NEW.org_id;
  IF budget_kind IS DISTINCT FROM action_kind THEN
    RAISE EXCEPTION 'cost_reservations: a sandbox budget holds sandbox actions only, and a real budget none of them'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER cost_reservations_sandbox BEFORE INSERT ON "cost_reservations"
  FOR EACH ROW EXECUTE FUNCTION check_reservation_sandbox();
--> statement-breakpoint
-- The sandbox budget of the session's org in one currency, made on first use (ADR-014 §2.2). The
-- limit comes from the server's configuration and is used only when the row is made. Two first
-- proposals at once make one row: the loser of the unique key reads the winner's.
CREATE FUNCTION ensure_sandbox_budget(p_currency text, p_limit_micros numeric) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  found uuid;
BEGIN
  IF o IS NULL THEN
    RAISE EXCEPTION 'ensure_sandbox_budget: no org in the session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_currency IS NULL OR p_limit_micros IS NULL OR p_limit_micros <= 0 THEN
    RAISE EXCEPTION 'ensure_sandbox_budget: a currency and a limit above zero'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO public.budgets (id, org_id, currency, limit_micros, period, sandbox)
    VALUES (gen_random_uuid(), o, p_currency, p_limit_micros, 'month', true)
    ON CONFLICT ON CONSTRAINT budgets_org_currency_period_key DO NOTHING;
  SELECT b.id INTO STRICT found FROM public.budgets b
   WHERE b.org_id = o AND b.currency = p_currency AND b.period = 'month' AND b.sandbox;
  RETURN found;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION ensure_sandbox_budget(text, numeric), check_action_sandbox(),
  check_reservation_sandbox(), guard_budget_sandbox() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION ensure_sandbox_budget(text, numeric) TO levyrail_app;
