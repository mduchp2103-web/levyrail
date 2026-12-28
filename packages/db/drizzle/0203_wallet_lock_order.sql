-- F14-9 (ADR-004a §2: the budget, then what hangs on it). A proposal locks its budget and then the wallet's
-- limits (0055, 0060). The approval and the token of an x402.payment locked the wallet here and the budget
-- after it (release_hold, start_call), so payments of one wallet at the same time ended each other as
-- deadlocks. wallet_recheck (0061) now takes the budget first, whether or not the caller needs it later:
-- one order of these two on every path. The lock is held to the caller's commit; under REPEATABLE READ (no
-- caller uses it) an approval can now get 40001, as a proposal does. Grants stay (REPLACE).
CREATE OR REPLACE FUNCTION wallet_recheck(p_action uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  a public.actions%ROWTYPE;
  s public.wallet_spend%ROWTYPE;
  l public.wallet_limits%ROWTYPE;
BEGIN
  SELECT x.* INTO a FROM public.actions x WHERE x.id = p_action AND x.org_id = o;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'wallet recheck: no such action in this session''s organization'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF a.type <> 'x402.payment' THEN
    RETURN NULL;
  END IF;
  SELECT x.* INTO s FROM public.wallet_spend x WHERE x.action_id = a.id;
  IF NOT FOUND OR EXISTS (SELECT 1 FROM public.wallet_spend_events e
                           WHERE e.action_id = a.id AND e.kind <> 'HELD') THEN
    RETURN 'wallet_hold_missing';
  END IF;
  -- 0203: the budget of the action's hold first, as start_call and release_hold lock it.
  PERFORM 1 FROM public.budgets bu
    JOIN public.cost_reservations cr ON cr.budget_id = bu.id
    JOIN public.model_operations op ON op.id = cr.operation_id
    WHERE op.action_id = a.id AND op.org_id = o FOR UPDATE OF bu;
  SELECT w.* INTO l FROM public.wallet_limits w
    WHERE w.org_id = s.org_id AND w.network = s.network AND w.asset = s.asset AND w.wallet = s.wallet
    FOR UPDATE;
  IF (l.allowed_recipients IS NOT NULL AND NOT (s.pay_to = ANY (l.allowed_recipients)))
     OR s.amount > l.max_per_payment
     OR l.max_per_payment = 0 OR l.max_per_day = 0 OR l.max_per_month = 0 THEN
    RETURN 'wallet_limit_changed';
  END IF;
  RETURN NULL;
END
$$;
