-- A note on 0100 (C4's nit on #1212), which no migration can reword: its header says "sandbox
-- never reaches a person's chat". Exactly: a sandbox action's mismatch and a sandbox key's anomaly
-- queue no alert; a switch that a PERSON turns on for a sandbox key does queue kill_switch_on,
-- because that is the person's own act on a real control.
--
-- Issue #771 (Codex; C3 on #278, 7581072388): the totals GET /v1/wallets shows are sums of
-- numeric(78,0) amounts, and the contract types each total as an amount of at most 78 digits.
-- With no limit set, two holds near 10^78 made a 79-digit total that failed the response's own
-- schema. An amount is the agent's to state, so the bound belongs where the hold is admitted:
-- wallet_hold refuses, as the monthly limit does, a hold that would bring what the wallet counts
-- in the month to 10^78 or more. The month's count (held plus spent, released excluded) is the
-- largest of the four totals, so the held totals always fit. Nothing is written for a refused
-- proposal. The spent totals are bounded where they are read (packages/db readLimits, same PR):
-- a spent hold counts the reported amount when that is larger (0062), and a report is recorded,
-- never refused, so only the read can keep a spent total to 78 digits (it states 10^78 - 1).
--
-- The body is that of 0060 with that one condition added (marked 0101). Same owner, same
-- SECURITY DEFINER and search_path; CREATE OR REPLACE keeps the grants of 0060.
CREATE OR REPLACE FUNCTION wallet_hold(p_action uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  a public.actions%ROWTYPE;
  p jsonb;
  l public.wallet_limits%ROWTYPE;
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
  IF v_amount > l.max_per_payment THEN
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
  IF day_total + v_amount > l.max_per_day THEN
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
        'max_per_payment', l.max_per_payment::text, 'max_per_day', l.max_per_day::text,
        'max_per_month', l.max_per_month::text,
        'left_today', (l.max_per_day - day_total - v_amount)::text,
        'left_this_month', (l.max_per_month - month_total - v_amount)::text), t);
  INSERT INTO public.wallet_spend_events (id, org_id, action_id, kind, recorded_at)
    VALUES (gen_random_uuid(), o, a.id, 'HELD', t);
END
$$;
