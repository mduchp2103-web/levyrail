-- C-4 (hard rule 7, 27/12/2026): a self-reported usage item whose provider request id is held by a
-- usage row of ANOTHER operation of the org is not metered on that row. The reporting operation's
-- hold stays PENDING (still counted) and a `usage_held_elsewhere` cost alert keeps the item for an
-- operator; the item's answer stays `duplicate`. The same id twice in one report is a duplicate as
-- before. Otherwise the body of 0054. The contract of 0054's comment now reads:
--   * held: items already metered on another operation are kept in the alert, not metered; the
--     other items are metered; an overage of those still blocks the budget (over_estimate
--     waits for the settlement); no METERED event, so the hold stays PENDING (counted) until an operator settles it.
--   * a second report of an operation with usage rows or a held alert is refused
--     (`hold_not_pending: this operation's usage is already reported`).
ALTER TABLE "cost_alerts" DROP CONSTRAINT "cost_alerts_kind_known";--> statement-breakpoint
ALTER TABLE "cost_alerts" ADD CONSTRAINT "cost_alerts_kind_known" CHECK ("cost_alerts"."kind" IN ('usage_mismatch', 'unsettled_report', 'usage_held_elsewhere'));--> statement-breakpoint
CREATE OR REPLACE FUNCTION record_reported_usage(p_operation uuid, p_items jsonb)
RETURNS TABLE (item integer, provider text, provider_request_id text, status text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  org uuid := public.app_current_org_id();
  o public.model_operations%ROWTYPE;
  r public.cost_reservations%ROWTYPE;
  it jsonb;
  n integer := 0;
  amount numeric;
  total numeric := 0;
  usage_id uuid;
  t timestamptz;
  p text;
  rid text;
  holder uuid;
  held jsonb := '[]'::jsonb;
BEGIN
  IF org IS NULL THEN
    RAISE EXCEPTION 'operation_not_found: no org in the session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) > 50 THEN
    RAISE EXCEPTION 'usage_invalid: usage is a list of at most 50 items'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM 1 FROM public.budgets bu
    JOIN public.cost_reservations cr ON cr.budget_id = bu.id
    WHERE cr.operation_id = p_operation AND cr.org_id = org FOR UPDATE OF bu;
  SELECT * INTO r FROM public.cost_reservations cr
    WHERE cr.operation_id = p_operation AND cr.org_id = org FOR UPDATE;
  IF FOUND THEN
    SELECT * INTO o FROM public.model_operations x
      WHERE x.id = p_operation AND x.org_id = org AND x.kind = 'action';
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'operation_not_found: no such operation' USING ERRCODE = 'check_violation';
  END IF;
  IF r.status <> 'PENDING' THEN
    RAISE EXCEPTION 'hold_not_pending: the hold is %', r.status USING ERRCODE = 'check_violation';
  END IF;
  -- 0194 (C-4): a hold left PENDING by usage held elsewhere waits for an operator; it is not
  -- reported a second time.
  IF EXISTS (SELECT 1 FROM public.cost_alerts ca
               WHERE ca.operation_id = o.id AND ca.kind = 'usage_held_elsewhere')
     OR EXISTS (SELECT 1 FROM public.usage_records u WHERE u.operation_id = o.id) THEN
    RAISE EXCEPTION 'hold_not_pending: this operation''s usage is already reported'
      USING ERRCODE = 'check_violation';
  END IF;
  -- Every item is checked before anything is written.
  FOR it IN SELECT e FROM jsonb_array_elements(p_items) AS x(e) LOOP
    n := n + 1;
    IF jsonb_typeof(it) <> 'object'
       OR coalesce(jsonb_typeof(it->'provider'), '') <> 'string' OR btrim(it->>'provider') = ''
       OR coalesce(jsonb_typeof(it->'provider_request_id'), '') <> 'string'
       OR btrim(it->>'provider_request_id') = ''
       OR coalesce(jsonb_typeof(it->'amount_micros'), '') <> 'string'
       -- Digits only (no sign, point or exponent), at most the 19 of the bigint range.
       OR (it->>'amount_micros') !~ '^(0|[1-9][0-9]{0,18})$'
       OR (it->>'amount_micros')::numeric > 9223372036854775807 THEN
      RAISE EXCEPTION 'usage_invalid: item % needs a provider, a provider_request_id and amount_micros as an integer string within the bigint range', n
        USING ERRCODE = 'invalid_parameter_value';
    END IF;
  END LOOP;
  t := clock_timestamp();
  n := 0;
  FOR it IN SELECT e FROM jsonb_array_elements(p_items) AS x(e) LOOP
    n := n + 1;
    p := it->>'provider';
    rid := it->>'provider_request_id';
    item := n; provider := p; provider_request_id := rid;
    amount := (it->>'amount_micros')::numeric;
    usage_id := gen_random_uuid();
    status := 'recorded';
    -- The unique index decides (org, provider, request id), also against a report of the same
    -- org on another budget that commits while this one runs.
    BEGIN
      INSERT INTO public.usage_records (id, org_id, operation_id, provider, provider_request_id,
          source, amount_micros)
        VALUES (usage_id, org, o.id, p, rid, 'self_reported', amount);
    EXCEPTION WHEN unique_violation THEN
      status := 'duplicate';
      -- 0194 (C-4, hard rule 7): an id held by a row of ANOTHER operation is not this
      -- operation's metering. The item is kept for an operator and the hold stays PENDING.
      SELECT u.operation_id INTO holder FROM public.usage_records u
        WHERE u.org_id = org AND u.provider = p AND u.provider_request_id = rid
          AND u.source = 'self_reported';
      IF holder IS DISTINCT FROM o.id THEN
        held := held || jsonb_build_array(jsonb_build_object('provider', p,
          'provider_request_id', rid, 'amount_micros', it->>'amount_micros', 'held_by', holder));
      END IF;
    END;
    IF status = 'recorded' THEN
      INSERT INTO public.cost_entries (id, org_id, operation_id, kind, amount_num, amount_den,
          currency, source_ref, occurred_at)
        VALUES (gen_random_uuid(), org, o.id, 'metered', amount, 1, o.currency,
          'usage:' || usage_id::text, t);
      total := total + amount;
    END IF;
    RETURN NEXT;
  END LOOP;
  IF total > r.amount_micros THEN
    INSERT INTO public.cost_entries (id, org_id, operation_id, kind, amount_num, amount_den,
        currency, source_ref, occurred_at)
      VALUES (gen_random_uuid(), org, o.id, 'overage', total - r.amount_micros, 1, o.currency,
        'reported', t);
  END IF;
  IF jsonb_array_length(held) > 0 THEN
    INSERT INTO public.cost_alerts (id, org_id, operation_id, kind, data)
      VALUES (gen_random_uuid(), org, o.id, 'usage_held_elsewhere', jsonb_build_object('items', held));
    -- No METERED event here, so apply_cost_event cannot see the overage entry: an overage of the
    -- recorded items blocks the budget as it would have (ADR-004b §1). over_estimate changes only
    -- with the METERED event (guard_cost_rows), so it waits for the operator's settlement.
    IF total > r.amount_micros THEN
      UPDATE public.budgets SET blocked_at = now(), blocked_reason = 'overage'
        WHERE id = r.budget_id AND blocked_at IS NULL;
    END IF;
    RETURN;
  END IF;
  INSERT INTO public.cost_events (id, org_id, operation_id, from_status, to_status, reason, occurred_at)
    VALUES (gen_random_uuid(), org, o.id, 'PENDING', 'METERED', 'self_reported', t);
END
$$;
