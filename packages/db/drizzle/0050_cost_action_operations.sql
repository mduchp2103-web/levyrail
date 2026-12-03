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
ALTER TABLE "model_operations" ADD CONSTRAINT "model_operations_shape" CHECK (("model_operations"."kind" = 'generate' AND "model_operations"."workflow_id" IS NOT NULL AND "model_operations"."provider" IS NOT NULL
          AND "model_operations"."model" IS NOT NULL AND "model_operations"."price_version_id" IS NOT NULL
          AND "model_operations"."max_input_tokens" IS NOT NULL AND "model_operations"."max_output_tokens" IS NOT NULL
          AND "model_operations"."action_id" IS NULL AND "model_operations"."currency" IS NULL)
        OR ("model_operations"."kind" = 'action' AND "model_operations"."action_id" IS NOT NULL AND "model_operations"."currency" IS NOT NULL
          AND "model_operations"."currency" ~ '^[A-Z]{3}$'
          AND "model_operations"."workflow_id" IS NULL AND "model_operations"."provider" IS NULL AND "model_operations"."model" IS NULL
          AND "model_operations"."price_version_id" IS NULL AND "model_operations"."max_input_tokens" IS NULL
          AND "model_operations"."max_output_tokens" IS NULL AND "model_operations"."provider_request_id" IS NULL));--> statement-breakpoint
ALTER TABLE "model_operations" ADD CONSTRAINT "model_operations_kind_known" CHECK ("model_operations"."kind" IN ('generate', 'action'));--> statement-breakpoint
ALTER TABLE "model_operations" ADD CONSTRAINT "model_operations_sizes" CHECK ("model_operations"."cost_cap_micros" < 'Infinity'
        AND (("model_operations"."kind" = 'generate' AND "model_operations"."max_input_tokens" > 0 AND "model_operations"."max_output_tokens" > 0
            AND "model_operations"."cost_cap_micros" > 0)
          OR ("model_operations"."kind" = 'action' AND "model_operations"."cost_cap_micros" >= 0)));
--> statement-breakpoint
-- LEV-012 S4a (docs/lev-012/spec.md §6.1; ADR-007 §2.6 "Hold"; ADR-004b §1). A cost operation is
-- either a model call (`generate`, unchanged) or the hold of one delegated action (`action`):
-- one per action, of the action's org, in the currency of its estimate. action_id and currency
-- are immutable like every column but cost_status (guard_cost_rows, 0018).
DROP TRIGGER model_operations_same_org ON "model_operations";
--> statement-breakpoint
CREATE TRIGGER model_operations_same_org BEFORE INSERT ON "model_operations"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('workflow_id:workflows', 'action_id:actions');
--> statement-breakpoint
-- As 0018 for `generate`. An `action` operation has no price version: its cap is the customer's
-- estimate, taken as given (an integer ≥ 0 by the table checks).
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
-- The reserve step (amends 0019). Two changes:
--   * the operation's currency (its column for `action`, the price currency for `generate`) must
--     be the budget's: nothing is converted;
--   * spent is exact (ADR-004b §1), replacing the upper bound of 0019: for the UTC month of the
--     hold being made, per operation reserved on this budget, its reconciled entries of that
--     month if it has any, otherwise its metered entries, plus its adjustments, each by the month
--     of the entry's occurred_at. Overage entries are annotations and are never added.
--     spent + held + cap ≤ limit is compared as exact rationals: spent = sn/sd with sd > 0, so
--     the test is sn + (held + cap)·sd ≤ limit·sd, in numeric integers (no rounding, no float).
-- Held is unchanged: live RESERVED plus every PENDING.
CREATE OR REPLACE FUNCTION check_reservation_start() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  op public.model_operations%ROWTYPE;
  b public.budgets%ROWTYPE;
  e record;
  op_currency text;
  sn numeric := 0;
  sd numeric := 1;
  g numeric;
  held numeric;
  t timestamptz;
  m0 timestamptz;
  m1 timestamptz;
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
  -- One wall-clock instant, taken after the lock (0019): the new hold must still be live then,
  -- existing holds are counted live as of it, and it names the month whose spend is counted.
  t := clock_timestamp();
  IF (NEW.expires_at > t) IS NOT TRUE THEN
    RAISE EXCEPTION 'cost_reservations: a new reservation expires in the future'
      USING ERRCODE = 'check_violation';
  END IF;
  op_currency := CASE op.kind WHEN 'action' THEN op.currency
    ELSE (SELECT pv.currency FROM public.price_versions pv WHERE pv.id = op.price_version_id) END;
  IF b.currency IS DISTINCT FROM op_currency THEN
    RAISE EXCEPTION 'cost_reservations: the budget currency differs from the operation''s currency'
      USING ERRCODE = 'check_violation';
  END IF;
  IF b.blocked_at IS NOT NULL THEN
    RAISE EXCEPTION 'budget_blocked: the budget is blocked'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The UTC month of t, as timestamp arithmetic: timestamptz + interval '1 month' would add the
  -- month in the session's time zone (independent review at a7e8bda). An operation whose metered
  -- and reconciled entries fall in different months counts each in its own month.
  m0 := date_trunc('month', t AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  m1 := (date_trunc('month', t AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC';
  FOR e IN
    WITH month_entries AS (
      SELECT ce.operation_id, ce.kind, ce.amount_num, ce.amount_den
        FROM public.cost_entries ce
        JOIN public.cost_reservations cr ON cr.operation_id = ce.operation_id
        WHERE cr.budget_id = b.id AND ce.kind <> 'overage'
          AND ce.occurred_at >= m0 AND ce.occurred_at < m1
    ), per_operation AS (
      SELECT operation_id, bool_or(kind = 'reconciled') AS has_reconciled
        FROM month_entries GROUP BY operation_id
    )
    SELECT me.amount_num, me.amount_den
      FROM month_entries me JOIN per_operation po USING (operation_id)
      WHERE me.kind = 'adjustment'
         OR me.kind = CASE WHEN po.has_reconciled THEN 'reconciled' ELSE 'metered' END
  LOOP
    sn := sn * e.amount_den + e.amount_num * sd;
    sd := sd * e.amount_den;
    g := gcd(sn, sd);
    IF g > 1 THEN
      sn := sn / g;
      sd := sd / g;
    END IF;
  END LOOP;
  -- held: RESERVED before expiry (wall clock), and every PENDING one: an ambiguous outcome keeps
  -- its full hold after expiry (spec §3, §4.3).
  SELECT coalesce(sum(amount_micros) FILTER (WHERE (status = 'RESERVED' AND expires_at > t)
      OR status = 'PENDING'), 0)
    INTO held
    FROM public.cost_reservations WHERE budget_id = b.id;
  IF (sn + (held + NEW.amount_micros) * sd <= b.limit_micros * sd) IS NOT TRUE THEN
    RAISE EXCEPTION 'budget_exceeded: the hold does not fit the budget'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- As 0022, with the entry's currency taken from the operation (its column for `action`). Usage
-- of an `action` operation has no provider to match and stays refused until its write path
-- (LEV-012 S6).
CREATE OR REPLACE FUNCTION stamp_cost_rows() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  cur text;
  prov text;
  st text;
BEGIN
  NEW.recorded_at := now();
  -- The writing transaction, never the caller's (0022).
  NEW.created_xact := pg_current_xact_id()::text;
  SELECT CASE o.kind WHEN 'action' THEN o.currency ELSE pv.currency END, o.provider, o.cost_status
    INTO cur, prov, st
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
