-- F13-5 (ADR-019a §3a.7): the low limits of Base mainnet, "while mainnet is new", were approved and
-- written in the spec (§4.14), and nothing enforced them. The ceiling is a closed list in the
-- database: no environment value reaches it, and raising it is a migration. It is counted in atomic
-- units, whatever the asset. The org's own limit may be lower and is never raised by it; a wallet with
-- no limit of its own has the ceiling. It is checked where the org's limits are: at the proposal
-- (wallet_hold: per payment and per UTC day) and at the approval and the token (wallet_recheck: per
-- payment, as ADR-009 §2.4a). The two bodies are those of 0101 and 0206 with the lines marked 0207;
-- CREATE OR REPLACE keeps their grants. The list names the TEST networks, which have no ceiling: a
-- network nobody listed has one, so a mainnet added later cannot start without it.
CREATE FUNCTION wallet_network_ceiling(p_network text, OUT per_payment numeric, OUT per_day numeric)
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE WHEN t.test THEN NULL ELSE 1000000 END::numeric,
         CASE WHEN t.test THEN NULL ELSE 5000000 END::numeric
    FROM (SELECT coalesce(p_network IN ('eip155:84532',
            'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1'), false) AS test) t
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION wallet_network_ceiling(text) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION wallet_hold(p_action uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  a public.actions%ROWTYPE;
  p jsonb;
  l public.wallet_limits%ROWTYPE;
  c record; -- 0207
  per_payment numeric;
  per_day numeric;
  v_amount numeric;
  d date;
  m0 date;
  day_total numeric;
  month_total numeric;
  day_held numeric;
  month_held numeric;
  t timestamptz;
BEGIN
  SELECT x.* INTO a FROM public.actions x WHERE x.id = p_action AND x.org_id = o;
  IF NOT FOUND OR a.type <> 'x402.payment' OR a.execution_mode <> 'delegated'
     OR a.policy_decision = 'DENY' OR a.authorization_status <> 'PENDING'
     OR a.execution_status <> 'NOT_STARTED' THEN
    RAISE EXCEPTION 'wallet hold: not a pending x402.payment proposal of this session''s organization'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT s.content -> 'payload' INTO p FROM public.action_snapshots s
    WHERE s.action_id = a.id AND s.org_id = o;
  IF p IS NULL OR jsonb_typeof(p -> 'amount') IS DISTINCT FROM 'string'
     OR (p ->> 'amount') !~ '^[1-9][0-9]{0,77}$' THEN
    RAISE EXCEPTION 'wallet hold: the snapshot has no x402 payment' USING ERRCODE = 'check_violation';
  END IF;
  v_amount := (p ->> 'amount')::numeric;
  SELECT w.* INTO l FROM public.wallet_limits w
    WHERE w.org_id = o AND w.network = p ->> 'network' AND w.asset = p ->> 'asset'
      AND w.wallet = p ->> 'wallet'
    FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'wallet_not_registered: no person has set limits for this wallet'
      USING ERRCODE = 'check_violation';
  END IF;
  -- As the budget's reserve step (0055): the write makes a REPEATABLE READ transaction that
  -- waited for this lock fail instead of counting from a snapshot older than the other hold.
  UPDATE public.wallet_limits w SET updated_at = w.updated_at
    WHERE w.org_id = l.org_id AND w.network = l.network AND w.asset = l.asset AND w.wallet = l.wallet;
  IF l.allowed_recipients IS NOT NULL AND NOT ((p ->> 'pay_to') = ANY (l.allowed_recipients)) THEN
    RAISE EXCEPTION 'wallet_recipient_not_allowed: the recipient is not on the wallet''s list'
      USING ERRCODE = 'check_violation';
  END IF;
  -- 0207: the lower of the org's own limit (NULL is none) and the network's ceiling applies.
  SELECT * INTO c FROM public.wallet_network_ceiling(l.network);
  per_payment := least(l.max_per_payment, c.per_payment);
  per_day := least(l.max_per_day, c.per_day);
  IF v_amount > per_payment THEN
    RAISE EXCEPTION 'wallet_limit_exceeded: per_payment' USING ERRCODE = 'check_violation';
  END IF;
  -- One instant, taken after the lock: it names the UTC day and month this amount counts in.
  t := clock_timestamp();
  d := (t AT TIME ZONE 'UTC')::date;
  m0 := date_trunc('month', d::timestamp)::date;
  SELECT coalesce(sum(x.counted) FILTER (WHERE x.counted_day = d), 0), coalesce(sum(x.counted), 0),
         coalesce(sum(x.amount) FILTER (WHERE x.counted_day = d AND x.kind IS NULL), 0),
         coalesce(sum(x.amount) FILTER (WHERE x.kind IS NULL), 0)
    INTO day_total, month_total, day_held, month_held
    FROM (SELECT s.counted_day, s.amount, e.kind, coalesce(e.counted_amount, s.amount) AS counted
            FROM public.wallet_spend s
            LEFT JOIN public.wallet_spend_events e ON e.action_id = s.action_id AND e.kind <> 'HELD'
           WHERE s.org_id = l.org_id AND s.network = l.network AND s.asset = l.asset
             AND s.wallet = l.wallet AND s.counted_day >= m0
             AND s.counted_day < (m0 + interval '1 month')::date) x
   WHERE x.kind IS DISTINCT FROM 'RELEASED';
  IF day_total + v_amount > per_day THEN
    RAISE EXCEPTION 'wallet_limit_exceeded: per_day held=%', day_held USING ERRCODE = 'check_violation';
  END IF;
  -- 0101: also when no monthly limit is set, the month's count stays below 10^78, so every total
  -- of this wallet fits the 78 digits an amount has (a comparison with a NULL limit is not true).
  IF month_total + v_amount > l.max_per_month OR month_total + v_amount >= 1e78::numeric THEN
    RAISE EXCEPTION 'wallet_limit_exceeded: per_month held=%', month_held USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO public.wallet_spend (action_id, org_id, network, asset, wallet, pay_to, amount,
      counted_day, limit_snapshot, held_at)
    VALUES (a.id, o, l.network, l.asset, l.wallet, p ->> 'pay_to', v_amount, d,
      jsonb_build_object(
        'max_per_payment', per_payment::text, 'max_per_day', per_day::text,
        'max_per_month', l.max_per_month::text,
        'left_today', (per_day - day_total - v_amount)::text,
        'left_this_month', (l.max_per_month - month_total - v_amount)::text)
        -- 0207: which of the two are the network's and not the org's; absent when none is.
        || CASE WHEN per_payment IS DISTINCT FROM l.max_per_payment
                  OR per_day IS DISTINCT FROM l.max_per_day
                THEN jsonb_build_object('network_ceiling', concat_ws(' ',
                  CASE WHEN per_payment IS DISTINCT FROM l.max_per_payment THEN 'per_payment' END,
                  CASE WHEN per_day IS DISTINCT FROM l.max_per_day THEN 'per_day' END))
                ELSE '{}'::jsonb END, t);
  INSERT INTO public.wallet_spend_events (id, org_id, action_id, kind, recorded_at)
    VALUES (gen_random_uuid(), o, a.id, 'HELD', t);
END
$$;
--> statement-breakpoint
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
  -- 0206: the erasure gate before both. It decides nothing here: an erased org is locked, and the kill switch refuses its token.
  PERFORM public.erasure_pass(o);
  -- 0205: the budget of the action's hold first, as start_call and release_hold lock it.
  PERFORM 1 FROM public.budgets bu
    JOIN public.cost_reservations cr ON cr.budget_id = bu.id
    JOIN public.model_operations op ON op.id = cr.operation_id
    WHERE op.action_id = a.id AND op.org_id = o FOR UPDATE OF bu;
  SELECT w.* INTO l FROM public.wallet_limits w
    WHERE w.org_id = s.org_id AND w.network = s.network AND w.asset = s.asset AND w.wallet = s.wallet
    FOR UPDATE;
  IF (l.allowed_recipients IS NOT NULL AND NOT (s.pay_to = ANY (l.allowed_recipients)))
     OR s.amount > l.max_per_payment
     -- 0207: the network's ceiling too: a hold taken before it, or before it was lowered.
     OR s.amount > (SELECT c.per_payment FROM public.wallet_network_ceiling(s.network) c)
     OR l.max_per_payment = 0 OR l.max_per_day = 0 OR l.max_per_month = 0 THEN
    RETURN 'wallet_limit_changed';
  END IF;
  RETURN NULL;
END
$$;
