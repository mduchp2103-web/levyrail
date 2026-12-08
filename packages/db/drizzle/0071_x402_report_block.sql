-- LEV-020 x402 (ADR-009 §2.6 as amended 7/12/2026; issue #845 item 1). store_x402_report() of
-- 0062 with one change, marked 0071: a `succeeded` report of an x402.payment without the block
-- is refused. Before, such a report counted the approved amount on the agent's word alone, so
-- an agent that paid more and left the block out was under-counted. The refusal aborts the
-- caller's transaction: no report row, no redeemed token, the hold stays HELD and the agent can
-- report again with the block. `failed` and `unknown` need no block; a person's resolution of an
-- UNKNOWN execution inserts no report row and is untouched (wallet_settle of 0062 counts the
-- approved amount there). The message starts with `report_invalid:`, which the API already
-- answers as a client error.
CREATE OR REPLACE FUNCTION store_x402_report() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  raw text := current_setting('levyrail.x402_report', true);
  b jsonb;
  s public.wallet_spend%ROWTYPE;
  m text[] := '{}';
  k text;
  t timestamptz;
BEGIN
  IF raw IS NULL OR raw = '' THEN
    -- 0071
    IF NEW.outcome = 'succeeded'
       AND EXISTS (SELECT 1 FROM public.wallet_spend x WHERE x.action_id = NEW.action_id) THEN
      RAISE EXCEPTION 'report_invalid: a succeeded report of an x402.payment carries the x402 block'
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
    RETURN NULL;
  END IF;
  PERFORM set_config('levyrail.x402_report', '', true);  -- one report, one block
  b := raw::jsonb;
  SELECT x.* INTO s FROM public.wallet_spend x WHERE x.action_id = NEW.action_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'x402_report: only an x402.payment action carries the block'
      USING ERRCODE = 'check_violation';
  END IF;
  IF jsonb_typeof(b) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'x402_report: the block is an object' USING ERRCODE = 'check_violation';
  END IF;
  FOREACH k IN ARRAY ARRAY['network', 'asset', 'payer', 'pay_to', 'amount', 'transaction'] LOOP
    IF jsonb_typeof(b -> k) IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'x402_report: % is a string', k USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  IF (b ->> 'amount') !~ '^(0|[1-9][0-9]{0,77})$' THEN
    RAISE EXCEPTION 'x402_report: amount is a canonical decimal string' USING ERRCODE = 'check_violation';
  END IF;
  IF b ->> 'network' <> s.network THEN m := m || 'network'::text; END IF;
  IF lower(b ->> 'asset') <> s.asset THEN m := m || 'asset'::text; END IF;
  IF lower(b ->> 'payer') <> s.wallet THEN m := m || 'payer'::text; END IF;
  IF lower(b ->> 'pay_to') <> s.pay_to THEN m := m || 'pay_to'::text; END IF;
  IF (b ->> 'amount')::numeric <> s.amount THEN m := m || 'amount'::text; END IF;
  t := clock_timestamp();
  INSERT INTO public.x402_reports (report_id, org_id, action_id, network, asset, payer, pay_to,
      amount, transaction, mismatch, recorded_at)
    VALUES (NEW.id, NEW.org_id, NEW.action_id, b ->> 'network', lower(b ->> 'asset'),
      lower(b ->> 'payer'), lower(b ->> 'pay_to'), (b ->> 'amount')::numeric, b ->> 'transaction', m, t);
  IF m && ARRAY['network', 'asset', 'payer', 'pay_to'] THEN
    INSERT INTO public.anomaly_alerts (id, org_id, rule, api_key_id, action_id, window_start,
        window_end, observed, threshold, recorded_at)
      VALUES (gen_random_uuid(), NEW.org_id, 'x402_report_mismatch', NEW.api_key_id, NEW.action_id,
        s.held_at, greatest(t, s.held_at + interval '1 microsecond'), 1, 1, t);
  END IF;
  RETURN NULL;
END
$$;
