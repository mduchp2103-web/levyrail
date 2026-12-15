-- ADR-004c §6 step 2 (issue #745 item 4): the reserve step reads the month's spent from
-- budget_spent_months (0112) instead of scanning every reservation the budget ever had. 0112
-- proved the table equal to the old scan (budget_month_spent_raw, the oracle); the drift function
-- stays the check. Only the spent read and the `held` filter change; every other check of 0055 is
-- unchanged and in the same order.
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
  -- cost_entries_month_spent in each entry's own transaction. The row is created at 0 if missing,
  -- then read FOR SHARE. A REPEATABLE READ or SERIALIZABLE caller whose snapshot predates an
  -- entry's commit fails with a serialization error instead of counting a stale total: the guard is
  -- the INSERT ... ON CONFLICT, which raises it whenever the row's latest version is not visible to
  -- the snapshot (created or updated by that entry). FOR SHARE raises it too on a row updated after
  -- the snapshot (FOR KEY SHARE would not: the entry writes only non-key columns), so the read
  -- stays guarded if the insert is ever skipped. Entry writers do not write the budget row, so its
  -- lock above does not give that error (ADR-004a's rule for holds).
  -- Same lock order as the entry writers: budget, then the month row.
  mon := date_trunc('month', t AT TIME ZONE 'UTC')::date;
  INSERT INTO public.budget_spent_months (org_id, budget_id, month, spent_num, spent_den)
    VALUES (b.org_id, b.id, mon, 0, 1)
    ON CONFLICT (budget_id, month) DO NOTHING;
  SELECT s.spent_num, s.spent_den INTO STRICT sn, sd
    FROM public.budget_spent_months s WHERE s.budget_id = b.id AND s.month = mon
    FOR SHARE;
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