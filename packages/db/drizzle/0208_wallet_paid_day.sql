-- ADR-009 §2.4b (F13-6): an amount counts in the day it may be paid. Until its token is issued it counts
-- in the current day; from then on in the day written on the token, under the lock of the wallet's limits.
-- Nothing that was approved is refused by this. Tokens older than this migration have no day: their
-- amounts stay in the day of their hold, and so do their receipts.
-- wallet_hold() is 0207's and check_execution_token_wallet() is 0061's, apart from the lines marked 0208.
ALTER TABLE "execution_tokens" ADD COLUMN "wallet_day" date;--> statement-breakpoint
GRANT SELECT (wallet_day) ON execution_tokens TO levyrail_app;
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
  -- One instant, taken after the lock: it names the UTC day and month of the totals. 0208: an amount
  -- without a token counts in that day, whatever day it was held on; one with a token in the token's day
  -- (in the day of its hold, for a token older than 0208). No offer is open longer than seven days, so
  -- a hold of more than 31 days before the month counts in no day of it.
  t := clock_timestamp();
  d := (t AT TIME ZONE 'UTC')::date;
  m0 := date_trunc('month', d::timestamp)::date;
  SELECT coalesce(sum(x.counted) FILTER (WHERE x.day = d), 0), coalesce(sum(x.counted), 0),
         coalesce(sum(x.amount) FILTER (WHERE x.day = d AND x.kind IS NULL), 0),
         coalesce(sum(x.amount) FILTER (WHERE x.kind IS NULL), 0)
    INTO day_total, month_total, day_held, month_held
    FROM (SELECT CASE WHEN k.action_id IS NULL AND e.kind IS NULL THEN d
                      ELSE coalesce(k.wallet_day, s.counted_day) END AS day,
                 s.amount, e.kind, coalesce(e.counted_amount, s.amount) AS counted
            FROM public.wallet_spend s
            LEFT JOIN public.wallet_spend_events e ON e.action_id = s.action_id AND e.kind <> 'HELD'
            LEFT JOIN public.execution_tokens k ON k.action_id = s.action_id
           WHERE s.org_id = l.org_id AND s.network = l.network AND s.asset = l.asset
             AND s.wallet = l.wallet AND s.counted_day >= m0 - 31) x
   WHERE x.kind IS DISTINCT FROM 'RELEASED' AND x.day >= m0
     AND x.day < (m0 + interval '1 month')::date;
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
CREATE OR REPLACE FUNCTION check_execution_token_wallet() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  refusal text;
BEGIN
  NEW.wallet_day := NULL;
  IF (SELECT x.type FROM public.actions x WHERE x.id = NEW.action_id) = 'x402.payment' THEN
    refusal := public.wallet_recheck(NEW.action_id);
    IF refusal IS NOT NULL THEN
      RAISE EXCEPTION 'action_not_executable: %', refusal USING ERRCODE = 'check_violation';
    END IF;
    -- 0208: under the lock of the wallet's limits, which the re-check took.
    NEW.wallet_day := (clock_timestamp() AT TIME ZONE 'UTC')::date;
  END IF;
  RETURN NEW;
END
$$;
