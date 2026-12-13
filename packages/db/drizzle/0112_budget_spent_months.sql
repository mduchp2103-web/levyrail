CREATE TABLE "budget_spent_months" (
	"org_id" uuid NOT NULL,
	"budget_id" uuid NOT NULL,
	"month" date NOT NULL,
	"spent_num" numeric NOT NULL,
	"spent_den" numeric NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "budget_spent_months_pk" PRIMARY KEY("budget_id","month"),
	CONSTRAINT "budget_spent_months_spent_num_integer" CHECK ("budget_spent_months"."spent_num" = trunc("budget_spent_months"."spent_num")),
	CONSTRAINT "budget_spent_months_spent_den_integer" CHECK ("budget_spent_months"."spent_den" = trunc("budget_spent_months"."spent_den")),
	CONSTRAINT "budget_spent_months_spent_den_positive" CHECK ("budget_spent_months"."spent_den" > 0),
	CONSTRAINT "budget_spent_months_spent_reduced" CHECK (("budget_spent_months"."spent_num" = 0 AND "budget_spent_months"."spent_den" = 1) OR ("budget_spent_months"."spent_num" <> 0 AND gcd("budget_spent_months"."spent_num", "budget_spent_months"."spent_den") = 1)),
	CONSTRAINT "budget_spent_months_first_day" CHECK (extract(day FROM "budget_spent_months"."month") = 1)
);
--> statement-breakpoint
ALTER TABLE "budget_spent_months" ADD CONSTRAINT "budget_spent_months_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget_spent_months" ADD CONSTRAINT "budget_spent_months_budget_id_budgets_id_fk" FOREIGN KEY ("budget_id") REFERENCES "public"."budgets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "budget_spent_months_org_idx" ON "budget_spent_months" USING btree ("org_id");--> statement-breakpoint
-- Hand-written from here. ADR-004c (issue #745 item 4): the reserve step read the month's spent
-- of a budget by scanning every reservation the budget ever had, under the budget lock. Now:
-- * budget_spent_months: per (budget, UTC month), the spent the scan computed before its floor,
--   kept by cost_entries_month_spent in each entry's own transaction (a projection of
--   cost_entries; no runtime role writes it).
-- * budget_month_spent_raw(budget, month): the old scan, without the floor: the oracle.
--   budget_month_spent (0096) becomes its floor, with the same results for its callers.
-- * budget_month_spent_drift(): every (budget, month) where the table and the oracle differ.
-- * check_reservation_start (body of 0055): reads one row; `held` reads only live statuses.
-- * An entry whose operation has no reservation is refused (the scan would count it later).
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
-- The writers lock budget → reservation → entry; this takes the same order and holds the two
-- tables until commit, so no entry lands between the fill and the trigger. A timeout rolls the
-- whole migration back; it is safe to rerun.
LOCK TABLE cost_reservations IN SHARE MODE;
--> statement-breakpoint
LOCK TABLE cost_entries IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
REVOKE ALL ON budget_spent_months FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON budget_spent_months TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "budget_spent_months" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY budget_spent_months_tenant ON "budget_spent_months" TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER budget_spent_months_same_org BEFORE INSERT OR UPDATE ON "budget_spent_months"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('budget_id:budgets');
--> statement-breakpoint
-- The spent of one budget in one UTC month as the reserve step of 0055 counted it, before the
-- floor at 0: per operation the reconciled entries replace the metered ones, adjustments are
-- added, overage notes are not. The oracle of the running total; runs as its caller.
CREATE FUNCTION budget_month_spent_raw(p_budget uuid, p_month date, OUT num numeric, OUT den numeric)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  e record;
  g numeric;
  m0 timestamptz := p_month::timestamp AT TIME ZONE 'UTC';
  m1 timestamptz := (p_month::timestamp + interval '1 month') AT TIME ZONE 'UTC';
BEGIN
  num := 0;
  den := 1;
  FOR e IN
    WITH month_entries AS (
      SELECT ce.operation_id, ce.kind, ce.amount_num, ce.amount_den
        FROM public.cost_entries ce
        JOIN public.cost_reservations cr ON cr.operation_id = ce.operation_id
        WHERE cr.budget_id = p_budget AND ce.kind <> 'overage'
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
    num := num * e.amount_den + e.amount_num * den;
    den := den * e.amount_den;
    g := gcd(num, den);
    IF g > 1 THEN
      num := div(num, g);
      den := div(den, g);
    END IF;
  END LOOP;
END
$$;
--> statement-breakpoint
-- 0096's function, now the floor of the oracle: same signature, same results.
CREATE OR REPLACE FUNCTION budget_month_spent(p_budget uuid, p_at timestamptz, OUT num numeric, OUT den numeric)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  SELECT r.num, r.den INTO num, den
    FROM public.budget_month_spent_raw(p_budget, date_trunc('month', p_at AT TIME ZONE 'UTC')::date) r;
  -- A credit never buys room above the limit (issue #745 item 2): spent is at least 0.
  IF num < 0 THEN
    num := 0;
    den := 1;
  END IF;
END
$$;
--> statement-breakpoint
-- One operation's contribution to one UTC month, as the scan counts it, leaving out the entries
-- in p_skip: adjustments plus its reconciled entries if it has any (not skipped) in the month,
-- else its metered ones. Reads only that operation's entries.
CREATE FUNCTION cost_operation_month_spent(p_operation uuid, p_month date, p_skip uuid[],
  OUT num numeric, OUT den numeric)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  e record;
  g numeric;
  m0 timestamptz := p_month::timestamp AT TIME ZONE 'UTC';
  m1 timestamptz := (p_month::timestamp + interval '1 month') AT TIME ZONE 'UTC';
  rec boolean;
BEGIN
  num := 0;
  den := 1;
  SELECT bool_or(ce.kind = 'reconciled') INTO rec
    FROM public.cost_entries ce
   WHERE ce.operation_id = p_operation AND ce.occurred_at >= m0 AND ce.occurred_at < m1
     AND NOT (ce.id = ANY (p_skip));
  FOR e IN
    SELECT ce.amount_num, ce.amount_den
      FROM public.cost_entries ce
     WHERE ce.operation_id = p_operation AND ce.occurred_at >= m0 AND ce.occurred_at < m1
       AND NOT (ce.id = ANY (p_skip))
       AND (ce.kind = 'adjustment'
         OR ce.kind = CASE WHEN coalesce(rec, false) THEN 'reconciled' ELSE 'metered' END)
  LOOP
    num := num * e.amount_den + e.amount_num * den;
    den := den * e.amount_den;
    g := gcd(num, den);
    IF g > 1 THEN
      num := div(num, g);
      den := div(den, g);
    END IF;
  END LOOP;
END
$$;
--> statement-breakpoint
-- The running total (ADR-004c §2.2), once per statement: for each (operation, month) the
-- statement touched, Δ = its contribution over all its entries − over its entries not in the
-- statement. Correct for any batch (a row-level trigger would see the whole statement from each
-- row). The budgets are locked first, in id order (writers already hold them: a no-op then).
CREATE FUNCTION cost_entries_month_spent() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  new_ids uuid[];
  r record;
  a record;
  o record;
  dn numeric;
  dd numeric;
  sn numeric;
  sd numeric;
  g numeric;
BEGIN
  IF EXISTS (SELECT 1 FROM ins i
              WHERE NOT EXISTS (SELECT 1 FROM public.cost_reservations cr
                                 WHERE cr.operation_id = i.operation_id)) THEN
    RAISE EXCEPTION 'cost_entries: the operation of an entry has no reservation'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM 1 FROM public.budgets bu
   WHERE bu.id IN (SELECT cr.budget_id FROM ins i
                     JOIN public.cost_reservations cr ON cr.operation_id = i.operation_id)
   ORDER BY bu.id FOR UPDATE;
  SELECT array_agg(i.id) INTO new_ids FROM ins i;
  FOR r IN
    SELECT DISTINCT cr.org_id, cr.budget_id, i.operation_id,
           date_trunc('month', i.occurred_at AT TIME ZONE 'UTC')::date AS m
      FROM ins i JOIN public.cost_reservations cr ON cr.operation_id = i.operation_id
     WHERE i.kind <> 'overage'
     ORDER BY cr.budget_id, m, i.operation_id
  LOOP
    SELECT x.num, x.den INTO a
      FROM public.cost_operation_month_spent(r.operation_id, r.m, '{}'::uuid[]) x;
    SELECT x.num, x.den INTO o
      FROM public.cost_operation_month_spent(r.operation_id, r.m, new_ids) x;
    dn := a.num * o.den - o.num * a.den;
    dd := a.den * o.den;
    CONTINUE WHEN dn = 0;
    INSERT INTO public.budget_spent_months (org_id, budget_id, month, spent_num, spent_den)
      VALUES (r.org_id, r.budget_id, r.m, 0, 1)
      ON CONFLICT (budget_id, month) DO NOTHING;
    SELECT s.spent_num, s.spent_den INTO sn, sd
      FROM public.budget_spent_months s
     WHERE s.budget_id = r.budget_id AND s.month = r.m FOR UPDATE;
    sn := sn * dd + dn * sd;
    sd := sd * dd;
    g := gcd(sn, sd);
    IF sn = 0 THEN
      sd := 1;
    ELSIF g > 1 THEN
      sn := div(sn, g);
      sd := div(sd, g);
    END IF;
    UPDATE public.budget_spent_months
       SET spent_num = sn, spent_den = sd, updated_at = clock_timestamp()
     WHERE budget_id = r.budget_id AND month = r.m;
  END LOOP;
  RETURN NULL;
END
$$;
--> statement-breakpoint
-- Every (budget, month) where the stored total and the oracle differ (a missing row is 0). An
-- incident when not empty; nothing rewrites the table on its own. Runs as its caller.
CREATE FUNCTION budget_month_spent_drift()
RETURNS TABLE (budget_id uuid, month date, stored_num numeric, stored_den numeric,
               scan_num numeric, scan_den numeric)
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  WITH pairs AS (
    SELECT s.budget_id, s.month FROM public.budget_spent_months s
    UNION
    SELECT DISTINCT cr.budget_id, date_trunc('month', ce.occurred_at AT TIME ZONE 'UTC')::date
      FROM public.cost_entries ce
      JOIN public.cost_reservations cr ON cr.operation_id = ce.operation_id
  )
  SELECT p.budget_id, p.month, coalesce(s.spent_num, 0), coalesce(s.spent_den, 1), x.num, x.den
    FROM pairs p
    LEFT JOIN public.budget_spent_months s ON s.budget_id = p.budget_id AND s.month = p.month
    CROSS JOIN LATERAL public.budget_month_spent_raw(p.budget_id, p.month) x
   WHERE coalesce(s.spent_num, 0) * x.den <> x.num * coalesce(s.spent_den, 1);
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION budget_month_spent_raw(uuid, date), cost_operation_month_spent(uuid, date, uuid[]),
  cost_entries_month_spent(), budget_month_spent_drift() FROM PUBLIC;
--> statement-breakpoint
-- The backfill: no stored entry may lack a reservation (it would be refused from now on and the
-- table could not match the oracle), then one row per (budget, month) that has entries.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cost_entries ce
              WHERE NOT EXISTS (SELECT 1 FROM cost_reservations cr
                                 WHERE cr.operation_id = ce.operation_id)) THEN
    RAISE EXCEPTION '0112: a stored cost entry has no reservation; resolve it before this migration';
  END IF;
END
$$;
--> statement-breakpoint
INSERT INTO budget_spent_months (org_id, budget_id, month, spent_num, spent_den)
SELECT b.org_id, p.budget_id, p.month, x.num, x.den
  FROM (SELECT DISTINCT cr.budget_id, date_trunc('month', ce.occurred_at AT TIME ZONE 'UTC')::date AS month
          FROM cost_entries ce JOIN cost_reservations cr ON cr.operation_id = ce.operation_id) p
  JOIN budgets b ON b.id = p.budget_id
  CROSS JOIN LATERAL budget_month_spent_raw(p.budget_id, p.month) x;
--> statement-breakpoint
CREATE TRIGGER cost_entries_month_spent AFTER INSERT ON "cost_entries"
  REFERENCING NEW TABLE AS ins FOR EACH STATEMENT EXECUTE FUNCTION cost_entries_month_spent();
--> statement-breakpoint
-- The reserve step (body of 0055) reads one row of the running total; `held` reads only the
-- reservations still RESERVED or PENDING.
CREATE OR REPLACE FUNCTION check_reservation_start() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  op public.model_operations%ROWTYPE;
  b public.budgets%ROWTYPE;
  op_currency text;
  sn numeric := 0;
  sd numeric := 1;
  held numeric;
  t timestamptz;
  mon date;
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
  -- Spent of the UTC month of t: one row of the running total (ADR-004c §2.3), kept by
  -- cost_entries_month_spent in each entry's own transaction. A missing row is 0.
  mon := date_trunc('month', t AT TIME ZONE 'UTC')::date;
  SELECT s.spent_num, s.spent_den INTO sn, sd
    FROM public.budget_spent_months s WHERE s.budget_id = b.id AND s.month = mon;
  IF NOT FOUND THEN
    sn := 0;
    sd := 1;
  END IF;
  -- A credit never buys room above the limit (issue #745 item 2): spent is at least 0.
  IF sn < 0 THEN
    sn := 0;
    sd := 1;
  END IF;
  -- held: RESERVED before expiry (wall clock), and every PENDING one: an ambiguous outcome keeps
  -- its full hold after expiry (spec §3, §4.3).
  -- Only rows still RESERVED or PENDING, through cost_reservations_budget_idx (budget_id, status):
  -- the same sum as the FILTER of 0055, without reading the budget's released history.
  SELECT coalesce(sum(amount_micros) FILTER (WHERE (status = 'RESERVED' AND expires_at > t)
      OR status = 'PENDING'), 0)
    INTO held
    FROM public.cost_reservations
   WHERE budget_id = b.id AND status IN ('RESERVED', 'PENDING');
  IF (sn + (held + NEW.amount_micros) * sd <= b.limit_micros * sd) IS NOT TRUE THEN
    RAISE EXCEPTION 'budget_exceeded: the hold does not fit the budget'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;