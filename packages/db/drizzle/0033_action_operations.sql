-- LEV-012 slice S4 (ADR-004b §1–§2, ADR-007 §2.2 steps 1–2, §2.6 "Hold"; docs/lev-012/spec.md §6):
-- the cost operation of a delegated action, the first two cost write paths, exact "spent".
-- * model_operations (the table keeps its name) gains kind 'action': it names its action and its
--   currency, its cap is the customer's estimate (0 is valid), and it has no provider, model,
--   price version or token limits. Every existing row is a 'generate' row and stays valid.
-- * The reserve step takes the currency of an action operation from the operation itself, and
--   computes "spent" exactly from cost entries of the current UTC month (ADR-004b §1) instead of
--   the upper bound of 0019.
-- * start_call (RESERVED → PENDING) and release_hold (RESERVED → RELEASED): SECURITY DEFINER,
--   the org from app.org_id, one cost event each. The runtime role still cannot insert a cost
--   event.
-- * At commit, a delegated action that ended before execution (DENIED, REJECTED, CANCELLED,
--   EXPIRED, INVALIDATED) has no hold left RESERVED; and no hold is created for an action that
--   has already ended.
ALTER TABLE "model_operations" DROP CONSTRAINT "model_operations_kind_known";--> statement-breakpoint
ALTER TABLE "model_operations" DROP CONSTRAINT "model_operations_sizes";--> statement-breakpoint
ALTER TABLE "model_operations" ALTER COLUMN "workflow_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "model_operations" ALTER COLUMN "provider" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "model_operations" ALTER COLUMN "model" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "model_operations" ALTER COLUMN "price_version_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "model_operations" ALTER COLUMN "max_input_tokens" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "model_operations" ALTER COLUMN "max_output_tokens" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "model_operations" ADD COLUMN "action_id" uuid;--> statement-breakpoint
ALTER TABLE "model_operations" ADD COLUMN "currency" text;--> statement-breakpoint
ALTER TABLE "model_operations" ADD CONSTRAINT "model_operations_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "model_operations_action_key" ON "model_operations" USING btree ("action_id") WHERE "model_operations"."action_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "model_operations" ADD CONSTRAINT "model_operations_kind_shape" CHECK (("model_operations"."kind" = 'generate' AND "model_operations"."workflow_id" IS NOT NULL AND "model_operations"."provider" IS NOT NULL
            AND "model_operations"."model" IS NOT NULL AND "model_operations"."price_version_id" IS NOT NULL
            AND "model_operations"."max_input_tokens" IS NOT NULL AND "model_operations"."max_output_tokens" IS NOT NULL
            AND "model_operations"."action_id" IS NULL AND "model_operations"."currency" IS NULL)
        OR ("model_operations"."kind" = 'action' AND "model_operations"."action_id" IS NOT NULL
            AND "model_operations"."currency" IS NOT NULL AND "model_operations"."currency" ~ '^[A-Z]{3}$'
            AND "model_operations"."workflow_id" IS NULL AND "model_operations"."provider" IS NULL AND "model_operations"."model" IS NULL
            AND "model_operations"."price_version_id" IS NULL AND "model_operations"."max_input_tokens" IS NULL
            AND "model_operations"."max_output_tokens" IS NULL AND "model_operations"."provider_request_id" IS NULL));--> statement-breakpoint
ALTER TABLE "model_operations" ADD CONSTRAINT "model_operations_kind_known" CHECK ("model_operations"."kind" IN ('generate', 'action'));--> statement-breakpoint
ALTER TABLE "model_operations" ADD CONSTRAINT "model_operations_sizes" CHECK ("model_operations"."cost_cap_micros" < 'Infinity' AND (
        ("model_operations"."kind" = 'generate' AND "model_operations"."max_input_tokens" > 0 AND "model_operations"."max_output_tokens" > 0 AND "model_operations"."cost_cap_micros" > 0)
        OR ("model_operations"."kind" = 'action' AND "model_operations"."cost_cap_micros" >= 0)));
--> statement-breakpoint
DROP TRIGGER model_operations_same_org ON "model_operations";
--> statement-breakpoint
CREATE TRIGGER model_operations_same_org BEFORE INSERT ON "model_operations"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('workflow_id:workflows', 'action_id:actions');
--> statement-breakpoint
-- A new operation starts RESERVED, stamped with the transaction time. A 'generate' operation is
-- checked as in 0018 (current price version, documented ceiling, cap covering it). An 'action'
-- operation belongs to a delegated action of the same org; its cap is the estimate as given.
CREATE OR REPLACE FUNCTION check_operation_start() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  pv public.price_versions%ROWTYPE;
  lim public.model_limits%ROWTYPE;
  tier public.price_tiers%ROWTYPE;
BEGIN
  NEW.created_at := now();
  IF NEW.cost_status <> 'RESERVED' OR NEW.over_estimate OR NEW.provider_request_id IS NOT NULL THEN
    RAISE EXCEPTION 'model_operations: a new operation starts RESERVED, without a request id'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.kind = 'action' THEN
    -- FOR SHARE: an event that ends the action waits for this transaction, and its own commit
    -- then meets this hold (check_action_hold_released). The action is still open: a hold is
    -- never created for an action that already ended, where nothing would ask for its release.
    PERFORM 1 FROM public.actions a
      WHERE a.id = NEW.action_id AND a.org_id = NEW.org_id AND a.execution_mode = 'delegated'
        AND a.authorization_status IN ('PENDING', 'AUTHORIZED')
        AND a.execution_status = 'NOT_STARTED' AND a.closed_at IS NULL
      FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'model_operations: an action operation belongs to a delegated action of its organization that is still open'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO pv FROM public.price_versions WHERE id = NEW.price_version_id;
  IF pv.model IS DISTINCT FROM NEW.model OR pv.provider IS DISTINCT FROM NEW.provider THEN
    RAISE EXCEPTION 'model_operations: the price version is for another provider or model'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (pv.effective_from <= now()) IS NOT TRUE OR EXISTS (
       SELECT 1 FROM public.price_versions n WHERE n.provider = pv.provider AND n.model = pv.model
         AND n.effective_from > pv.effective_from AND n.effective_from <= now()) THEN
    RAISE EXCEPTION 'model_operations: the price version is not the current one'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO lim FROM public.model_limits WHERE provider = NEW.provider AND model = NEW.model;
  IF (NEW.max_input_tokens >= lim.context_window_tokens
      AND NEW.max_output_tokens <= lim.max_output_tokens) IS NOT TRUE THEN
    RAISE EXCEPTION 'model_operations: the limits are not the documented ceiling of the model'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO tier FROM public.price_tiers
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
-- An operation's action never changes (guard_cost_rows lets only cost_status change), and one
-- action has one operation (unique index above).
--
-- "Spent" of a budget in the UTC month of `p_at`, as an exact rational (ADR-004b §1): per
-- operation reserved on the budget, its reconciled entries of that month if it has any there,
-- otherwise its metered entries, plus its adjustments, by the month of each entry's occurred_at.
-- Overage entries are annotations and are never added.
-- Never below the truth (independent review of this migration):
--   * an operation's month never counts below zero: a negative adjustment can cancel what that
--     operation spent, it cannot create room for other holds;
--   * a reconciled entry replaces the metered amount only within the same month: metering of
--     this month is not erased by a reconciliation dated in another one.
-- Entries are combined with integer arithmetic on numerators and denominators, so nothing is
-- rounded.
CREATE FUNCTION budget_spent(p_budget uuid, p_at timestamptz, OUT num numeric, OUT den numeric)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  m0 timestamptz := date_trunc('month', p_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  m1 timestamptz := (date_trunc('month', p_at AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC';
  g record;
  cur uuid;
  op_num numeric := 0;
  op_den numeric := 1;
  d numeric;
BEGIN
  num := 0;
  den := 1;
  FOR g IN
    SELECT e.operation_id AS op, e.amount_den AS gden, sum(e.amount_num) AS gnum
    FROM public.cost_entries e
    JOIN public.cost_reservations cr ON cr.operation_id = e.operation_id
    WHERE cr.budget_id = p_budget AND e.occurred_at >= m0 AND e.occurred_at < m1
      AND (e.kind IN ('reconciled', 'adjustment')
           OR (e.kind = 'metered' AND NOT EXISTS (
                 SELECT 1 FROM public.cost_entries r
                 WHERE r.operation_id = e.operation_id AND r.kind = 'reconciled'
                   AND r.occurred_at >= m0 AND r.occurred_at < m1)))
    GROUP BY e.operation_id, e.amount_den
    ORDER BY e.operation_id
  LOOP
    IF cur IS DISTINCT FROM g.op THEN
      -- The previous operation is complete: add it, floored at zero.
      IF op_num > 0 THEN
        num := num * op_den + op_num * den;
        den := den * op_den;
      END IF;
      cur := g.op;
      op_num := 0;
      op_den := 1;
    END IF;
    op_num := op_num * g.gden + g.gnum * op_den;
    op_den := op_den * g.gden;
    d := gcd(op_num, op_den);
    IF d > 1 THEN
      op_num := op_num / d;
      op_den := op_den / d;
    END IF;
  END LOOP;
  IF op_num > 0 THEN
    num := num * op_den + op_num * den;
    den := den * op_den;
  END IF;
  d := gcd(num, den);
  IF d > 1 THEN
    num := num / d;
    den := den / d;
  END IF;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION budget_spent(uuid, timestamptz) FROM PUBLIC;
--> statement-breakpoint
-- The reserve step (0019), with two changes: the currency of an 'action' operation is its own,
-- and spent is exact (budget_spent) instead of the full cap of every METERED/RECONCILED hold.
-- Everything else is as before: under the budget row lock (and a no-op write, so an older
-- snapshot fails instead of reading a stale sum), a blocked budget is refused and the cap is
-- admitted only if spent + held + cap <= limit, compared without rounding.
CREATE OR REPLACE FUNCTION check_reservation_start() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  op public.model_operations%ROWTYPE;
  b public.budgets%ROWTYPE;
  op_currency text;
  spent record;
  held numeric;
  t timestamptz;
BEGIN
  NEW.created_at := now();
  IF NEW.status <> 'RESERVED' OR NEW.released_at IS NOT NULL THEN
    RAISE EXCEPTION 'cost_reservations: a new reservation starts RESERVED'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO op FROM public.model_operations WHERE id = NEW.operation_id;
  IF NEW.amount_micros IS DISTINCT FROM op.cost_cap_micros THEN
    RAISE EXCEPTION 'cost_reservations: a reservation holds exactly the operation''s cap'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO b FROM public.budgets WHERE id = NEW.budget_id FOR UPDATE;
  UPDATE public.budgets SET limit_micros = limit_micros WHERE id = b.id;
  t := clock_timestamp();
  IF (NEW.expires_at > t) IS NOT TRUE THEN
    RAISE EXCEPTION 'cost_reservations: a new reservation expires in the future'
      USING ERRCODE = 'check_violation';
  END IF;
  IF op.kind = 'action' THEN
    op_currency := op.currency;
  ELSE
    SELECT pv.currency INTO op_currency FROM public.price_versions pv WHERE pv.id = op.price_version_id;
  END IF;
  IF b.currency IS DISTINCT FROM op_currency THEN
    RAISE EXCEPTION 'cost_reservations: the budget currency differs from the price currency'
      USING ERRCODE = 'check_violation';
  END IF;
  IF b.blocked_at IS NOT NULL THEN
    RAISE EXCEPTION 'budget_blocked: the budget is blocked'
      USING ERRCODE = 'check_violation';
  END IF;
  -- held: RESERVED before expiry (wall clock), and every PENDING one: an ambiguous outcome keeps
  -- its full hold after expiry (spec §3, §4.3).
  SELECT coalesce(sum(cr.amount_micros) FILTER (WHERE (cr.status = 'RESERVED' AND cr.expires_at > t)
           OR cr.status = 'PENDING'), 0)
    INTO held FROM public.cost_reservations cr WHERE cr.budget_id = b.id;
  SELECT s.num, s.den INTO spent FROM public.budget_spent(b.id, t) s;
  -- spent + held + cap <= limit, with spent = num/den and den > 0: no division, no rounding.
  IF (spent.num <= (b.limit_micros - held - NEW.amount_micros) * spent.den) IS NOT TRUE THEN
    RAISE EXCEPTION 'budget_exceeded: the hold does not fit the budget'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- stamp_cost_rows (0022) with the currency of an 'action' operation taken from the operation.
-- Usage for an action operation arrives with slice S6: until then the provider check refuses it
-- (an action operation has no provider), which is the closed side.
CREATE OR REPLACE FUNCTION stamp_cost_rows() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  cur text;
  prov text;
  st text;
BEGIN
  NEW.recorded_at := now();
  NEW.created_xact := pg_current_xact_id()::text;
  SELECT coalesce(pv.currency, o.currency), o.provider, o.cost_status INTO cur, prov, st
    FROM public.model_operations o LEFT JOIN public.price_versions pv ON pv.id = o.price_version_id
    WHERE o.id = NEW.operation_id;
  IF TG_TABLE_NAME = 'usage_records' THEN
    IF NEW.provider IS DISTINCT FROM prov OR st IS DISTINCT FROM 'PENDING' THEN
      RAISE EXCEPTION 'usage_records: usage belongs to a PENDING operation of the same provider'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF NEW.currency IS DISTINCT FROM cur THEN
      RAISE EXCEPTION 'cost_entries: the currency is not the operation''s price currency'
        USING ERRCODE = 'check_violation';
    END IF;
    IF (CASE NEW.kind WHEN 'metered' THEN st = 'PENDING' WHEN 'overage' THEN st = 'PENDING'
                      WHEN 'reconciled' THEN st = 'METERED' ELSE true END) IS NOT TRUE THEN
      RAISE EXCEPTION 'cost_entries: a % entry does not fit an operation that is %', NEW.kind, st
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- The two write paths of this slice. Each derives the tenant from app.org_id (never an
-- argument), takes the budget lock and then the reservation lock (the order of the reserve step
-- and of apply_cost_event), and writes one cost event; the event trigger applies it.
-- An operation of another org, or none, is the same "not found" (LRH00).
--   LRH01 hold_expired     the hold's expires_at has passed on the wall clock
--   LRH02 budget_blocked   the budget is blocked
--   LRH03 hold_not_reserved the hold is not RESERVED (already started, metered or released)
CREATE FUNCTION start_call(p_operation uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  r public.cost_reservations%ROWTYPE;
  b public.budgets%ROWTYPE;
BEGIN
  IF o IS NULL THEN
    RAISE EXCEPTION 'start_call: no organization in this session' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT bu.* INTO b FROM public.budgets bu JOIN public.cost_reservations cr ON cr.budget_id = bu.id
    WHERE cr.operation_id = p_operation AND cr.org_id = o FOR UPDATE OF bu;
  SELECT * INTO r FROM public.cost_reservations cr
    WHERE cr.operation_id = p_operation AND cr.org_id = o FOR UPDATE;
  IF r.id IS NULL THEN
    RAISE EXCEPTION 'cost operation not found' USING ERRCODE = 'LRH00';
  END IF;
  IF r.status <> 'RESERVED' THEN
    RAISE EXCEPTION 'hold_not_reserved: the hold is %', r.status USING ERRCODE = 'LRH03';
  END IF;
  IF (r.expires_at > clock_timestamp()) IS NOT TRUE THEN
    RAISE EXCEPTION 'hold_expired: the hold has expired' USING ERRCODE = 'LRH01';
  END IF;
  IF b.blocked_at IS NOT NULL THEN
    RAISE EXCEPTION 'budget_blocked: the budget is blocked' USING ERRCODE = 'LRH02';
  END IF;
  INSERT INTO public.cost_events (id, org_id, operation_id, from_status, to_status, actor_kind, occurred_at)
    VALUES (gen_random_uuid(), o, p_operation, 'RESERVED', 'PENDING', 'system', clock_timestamp());
END
$$;
--> statement-breakpoint
-- release_hold: RESERVED → RELEASED with a reason. An already released hold changes nothing and
-- returns false (two concurrent releases: one event, one released_at). A hold that is PENDING,
-- METERED or RECONCILED is refused: an unknown outcome keeps its hold.
CREATE FUNCTION release_hold(p_operation uuid, p_reason text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  r public.cost_reservations%ROWTYPE;
BEGIN
  IF o IS NULL THEN
    RAISE EXCEPTION 'release_hold: no organization in this session' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF btrim(coalesce(p_reason, '')) = '' OR length(p_reason) > 200 THEN
    RAISE EXCEPTION 'release_hold: a reason of 1 to 200 characters is required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM 1 FROM public.budgets bu JOIN public.cost_reservations cr ON cr.budget_id = bu.id
    WHERE cr.operation_id = p_operation AND cr.org_id = o FOR UPDATE OF bu;
  SELECT * INTO r FROM public.cost_reservations cr
    WHERE cr.operation_id = p_operation AND cr.org_id = o FOR UPDATE;
  IF r.id IS NULL THEN
    RAISE EXCEPTION 'cost operation not found' USING ERRCODE = 'LRH00';
  END IF;
  IF r.status = 'RELEASED' THEN
    RETURN false;
  END IF;
  IF r.status <> 'RESERVED' THEN
    RAISE EXCEPTION 'hold_not_reserved: the hold is %', r.status USING ERRCODE = 'LRH03';
  END IF;
  INSERT INTO public.cost_events (id, org_id, operation_id, from_status, to_status, actor_kind, reason, occurred_at)
    VALUES (gen_random_uuid(), o, p_operation, 'RESERVED', 'RELEASED', 'system', p_reason, clock_timestamp());
  RETURN true;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION start_call(uuid), release_hold(uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION start_call(uuid), release_hold(uuid, text) TO levyrail_app;
--> statement-breakpoint
-- A delegated action that ends before execution gives its hold back in the same transaction
-- (ADR-007 §2.2 step 2): at commit, after an event to DENIED, REJECTED, CANCELLED, EXPIRED or
-- INVALIDATED, the action's hold is not RESERVED. A hold that already left RESERVED is not this rule's business.
CREATE FUNCTION check_action_hold_released() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.axis = 'authorization' AND NEW.to_status IN ('DENIED', 'REJECTED', 'CANCELLED', 'EXPIRED', 'INVALIDATED')
     AND EXISTS (SELECT 1 FROM public.model_operations op
                 JOIN public.cost_reservations cr ON cr.operation_id = op.id
                 WHERE op.action_id = NEW.action_id AND cr.status = 'RESERVED') THEN
    RAISE EXCEPTION 'action %: ended as % with its budget hold still reserved', NEW.action_id, NEW.to_status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER action_events_hold_released AFTER INSERT ON "action_events"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_action_hold_released();
--> statement-breakpoint
REVOKE ALL ON FUNCTION check_action_hold_released() FROM PUBLIC;
