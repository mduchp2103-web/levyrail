-- ADR-004e: a zero estimate at a full budget. A budget is full when what is spent and held has reached
-- its limit. A hold of 0 always fits, so any number of them passed there.
--  * check_reservation_start() (0113): at a full budget a hold of 0 is refused (`budget_exceeded`) while
--    another one of that budget is open.
--  * start_call() (0051): at a full budget an action's hold of 0 does not start (`action_not_executable`,
--    detail `budget_full`) while another one waits for its outcome.
-- Both bodies are as they were but for the places marked ADR-004e. A budget with room does not change,
-- nor does any hold above 0. No table, grant or signature changes.
CREATE OR REPLACE FUNCTION check_reservation_start() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  op public.model_operations%ROWTYPE;
  b public.budgets%ROWTYPE;
  op_currency text;
  sn numeric := 0;
  sd numeric := 1;
  held numeric;
  zeros integer;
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
      OR status = 'PENDING'), 0),
         -- ADR-004e §2: the open holds of 0, by the same filter.
         count(*) FILTER (WHERE amount_micros = 0
           AND ((status = 'RESERVED' AND expires_at > t) OR status = 'PENDING'))
    INTO held, zeros
    FROM public.cost_reservations
   WHERE budget_id = b.id AND status IN ('RESERVED', 'PENDING');
  IF (sn + (held + NEW.amount_micros) * sd <= b.limit_micros * sd) IS NOT TRUE THEN
    RAISE EXCEPTION 'budget_exceeded: the hold does not fit the budget'
      USING ERRCODE = 'check_violation';
  END IF;
  -- ADR-004e §2 point 2: a hold of 0 needs no room, so at a full budget only one may be open.
  IF NEW.amount_micros = 0 AND zeros > 0 AND (sn + held * sd < b.limit_micros * sd) IS NOT TRUE THEN
    RAISE EXCEPTION 'budget_exceeded: the budget is full and another hold of 0 is open'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION start_call(p_operation uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org uuid := public.app_current_org_id();
  b public.budgets%ROWTYPE;
  r public.cost_reservations%ROWTYPE;
  t timestamptz;
  mon date;
  sn numeric;
  sd numeric;
  held numeric;
BEGIN
  IF org IS NULL THEN
    RAISE EXCEPTION 'operation_not_found: no org in the session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT bu.* INTO b FROM public.budgets bu
    JOIN public.cost_reservations cr ON cr.budget_id = bu.id
    WHERE cr.operation_id = p_operation AND cr.org_id = org FOR UPDATE OF bu;
  SELECT * INTO r FROM public.cost_reservations cr
    WHERE cr.operation_id = p_operation AND cr.org_id = org FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'operation_not_found: no such operation' USING ERRCODE = 'check_violation';
  END IF;
  IF r.status <> 'RESERVED' THEN
    RAISE EXCEPTION 'hold_not_reserved: the hold is %', r.status USING ERRCODE = 'check_violation';
  END IF;
  IF (r.expires_at > clock_timestamp()) IS NOT TRUE THEN
    RAISE EXCEPTION 'hold_expired: the hold has expired' USING ERRCODE = 'check_violation';
  END IF;
  IF b.blocked_at IS NOT NULL THEN
    RAISE EXCEPTION 'budget_blocked: the budget is blocked' USING ERRCODE = 'check_violation';
  END IF;
  -- ADR-004e §2 point 3: at a full budget an action's hold of 0 starts only when no other hold of 0
  -- waits for its outcome. The budget's row is locked above; the no-op update gives a caller with an
  -- older snapshot a serialization error, as in check_reservation_start (0113).
  IF r.amount_micros = 0 THEN
    UPDATE public.budgets SET limit_micros = limit_micros WHERE id = b.id;
    IF (SELECT o.kind FROM public.model_operations o WHERE o.id = p_operation) = 'action'
       AND EXISTS (SELECT 1 FROM public.cost_reservations x WHERE x.budget_id = b.id
                     AND x.status = 'PENDING' AND x.amount_micros = 0 AND x.id <> r.id) THEN
      -- Spent and held as the reserve step reads them.
      t := clock_timestamp();
      mon := date_trunc('month', t AT TIME ZONE 'UTC')::date;
      INSERT INTO public.budget_spent_months (org_id, budget_id, month, spent_num, spent_den)
        VALUES (b.org_id, b.id, mon, 0, 1)
        ON CONFLICT (budget_id, month) DO NOTHING;
      SELECT s.spent_num, s.spent_den INTO STRICT sn, sd
        FROM public.budget_spent_months s WHERE s.budget_id = b.id AND s.month = mon
        FOR SHARE;
      IF sn < 0 THEN
        sn := 0;
        sd := 1;
      END IF;
      SELECT coalesce(sum(x.amount_micros) FILTER (WHERE (x.status = 'RESERVED' AND x.expires_at > t)
          OR x.status = 'PENDING'), 0)
        INTO held
        FROM public.cost_reservations x
       WHERE x.budget_id = b.id AND x.status IN ('RESERVED', 'PENDING');
      IF (sn + held * sd < b.limit_micros * sd) IS NOT TRUE THEN
        RAISE EXCEPTION 'action_not_executable: budget_full' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;
  BEGIN
    INSERT INTO public.cost_events (id, org_id, operation_id, from_status, to_status, occurred_at)
      VALUES (gen_random_uuid(), org, p_operation, 'RESERVED', 'PENDING', clock_timestamp());
  EXCEPTION WHEN check_violation THEN
    -- The event trigger checks expiry again on its own clock reading: a hold that expired
    -- between the two readings is still an expired hold, not an unnamed refusal.
    IF (r.expires_at > clock_timestamp()) IS NOT TRUE THEN
      RAISE EXCEPTION 'hold_expired: the hold has expired' USING ERRCODE = 'check_violation';
    END IF;
    RAISE;
  END;
END
$$;
