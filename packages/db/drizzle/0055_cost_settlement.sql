-- LEV-012 S6b (docs/lev-012/spec.md §8.1; ADR-004b §2–§3). The three remaining write paths of
-- the cost axis, each SECURITY DEFINER, org from app.org_id, lock order budget → reservation,
-- rows and cost event in one transaction; and the floor of spent in the reserve step.
-- No table changes: apply_cost_event (0054) already holds the rules these paths satisfy.

-- The reserve step (amends 0050): spent of the month is never below 0.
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
  -- A credit never buys room above the limit (issue #745 item 2): spent is at least 0.
  IF sn < 0 THEN
    sn := 0;
    sd := 1;
  END IF;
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
-- record_provider_rejection: the provider refused the request with a documented status, so
-- nothing was charged: PENDING → RELEASED (reason provider_rejected). `generate` operations
-- only. Returns false and writes nothing when the hold is already RELEASED.
-- Errors by prefix: operation_not_found, rejection_invalid (a status outside 400, 401, 403,
-- 404, 413, 429 or a blank error class; invalid_parameter_value), hold_not_pending.
CREATE FUNCTION record_provider_rejection(p_operation uuid, p_http_status integer, p_error_class text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org uuid := public.app_current_org_id();
  r public.cost_reservations%ROWTYPE;
BEGIN
  IF org IS NULL THEN
    RAISE EXCEPTION 'operation_not_found: no org in the session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_http_status IS NULL OR p_http_status NOT IN (400, 401, 403, 404, 413, 429)
     OR regexp_replace(coalesce(p_error_class, ''), '[[:space:]  -​　]', '', 'g') = '' THEN
    RAISE EXCEPTION 'rejection_invalid: a documented rejection status and an error class are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM 1 FROM public.budgets bu
    JOIN public.cost_reservations cr ON cr.budget_id = bu.id
    WHERE cr.operation_id = p_operation AND cr.org_id = org FOR UPDATE OF bu;
  SELECT cr.* INTO r FROM public.cost_reservations cr
    JOIN public.model_operations o ON o.id = cr.operation_id
    WHERE cr.operation_id = p_operation AND cr.org_id = org AND o.kind = 'generate' FOR UPDATE OF cr;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'operation_not_found: no such operation' USING ERRCODE = 'check_violation';
  END IF;
  IF r.status = 'RELEASED' THEN
    RETURN false;
  END IF;
  IF r.status <> 'PENDING' THEN
    RAISE EXCEPTION 'hold_not_pending: the hold is %', r.status USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO public.cost_events (id, org_id, operation_id, from_status, to_status, reason, data, occurred_at)
    VALUES (gen_random_uuid(), org, p_operation, 'PENDING', 'RELEASED', 'provider_rejected',
      jsonb_build_object('http_status', p_http_status, 'error_class', p_error_class), clock_timestamp());
  RETURN true;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION record_provider_rejection(uuid, integer, text) FROM PUBLIC, levyrail_auth;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION record_provider_rejection(uuid, integer, text) TO levyrail_app;
--> statement-breakpoint
-- operator_settle_unknown (ADR-004b §3): a person settles a hold whose outcome nobody knows.
-- p_user is the signed-in user (the route takes it from the session, never from the request
-- body) and must belong to the operation's own org; the note is required.
--   'not_charged'     PENDING → RELEASED (reason operator_not_charged);
--   'charged_at_cap'  a metered entry equal to the hold, source 'operator:<event id>', then
--                     PENDING → METERED (reason operator_charged_at_cap).
-- Both kinds of operation. No system path settles an unknown outcome: until this is called the
-- hold stays PENDING and counted, also after its expires_at.
-- Errors by prefix: operation_not_found (also a user who is not of this org: one answer),
-- settle_invalid (an unknown decision or a blank note; invalid_parameter_value),
-- hold_not_pending.
CREATE FUNCTION operator_settle_unknown(p_operation uuid, p_user uuid, p_decision text, p_note text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org uuid := public.app_current_org_id();
  o public.model_operations%ROWTYPE;
  r public.cost_reservations%ROWTYPE;
  ev uuid := gen_random_uuid();
  t timestamptz;
  cur text;
BEGIN
  IF org IS NULL THEN
    RAISE EXCEPTION 'operation_not_found: no org in the session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_decision IS NULL OR p_decision NOT IN ('not_charged', 'charged_at_cap')
     OR regexp_replace(coalesce(p_note, ''), '[[:space:]  -​　]', '', 'g') = '' THEN
    RAISE EXCEPTION 'settle_invalid: a decision (not_charged or charged_at_cap) and a note are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM 1 FROM public.budgets bu
    JOIN public.cost_reservations cr ON cr.budget_id = bu.id
    WHERE cr.operation_id = p_operation AND cr.org_id = org FOR UPDATE OF bu;
  SELECT * INTO r FROM public.cost_reservations cr
    WHERE cr.operation_id = p_operation AND cr.org_id = org FOR UPDATE;
  IF FOUND THEN
    SELECT * INTO o FROM public.model_operations x WHERE x.id = p_operation AND x.org_id = org;
  END IF;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_user AND u.org_id = org) THEN
    RAISE EXCEPTION 'operation_not_found: no such operation' USING ERRCODE = 'check_violation';
  END IF;
  IF r.status <> 'PENDING' THEN
    RAISE EXCEPTION 'hold_not_pending: the hold is %', r.status USING ERRCODE = 'check_violation';
  END IF;
  t := clock_timestamp();
  IF p_decision = 'charged_at_cap' THEN
    cur := CASE o.kind WHEN 'action' THEN o.currency
      ELSE (SELECT pv.currency FROM public.price_versions pv WHERE pv.id = o.price_version_id) END;
    INSERT INTO public.cost_entries (id, org_id, operation_id, kind, amount_num, amount_den, currency,
        source_ref, occurred_at)
      VALUES (gen_random_uuid(), org, o.id, 'metered', r.amount_micros, 1, cur, 'operator:' || ev::text, t);
  END IF;
  INSERT INTO public.cost_events (id, org_id, operation_id, from_status, to_status, reason, data,
      occurred_at, actor_kind, actor_user_id)
    VALUES (ev, org, o.id, 'PENDING',
      CASE p_decision WHEN 'charged_at_cap' THEN 'METERED' ELSE 'RELEASED' END,
      CASE p_decision WHEN 'charged_at_cap' THEN 'operator_charged_at_cap' ELSE 'operator_not_charged' END,
      jsonb_build_object('note', p_note), t, 'user', p_user);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION operator_settle_unknown(uuid, uuid, text, text) FROM PUBLIC, levyrail_auth;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION operator_settle_unknown(uuid, uuid, text, text) TO levyrail_app;
--> statement-breakpoint
-- record_reconciliation (ADR-004b §2): the amount the provider billed replaces the metered
-- amount in spent: a `reconciled` entry (exact, reduced here; p_level names the billing source's
-- level, p_source_ref the billing record), then METERED → RECONCILED. `generate` operations
-- only. No runtime role may call it: the only source is a provider's billing data, imported by
-- the owner (LEV-004c is deferred; nothing calls a provider yet).
-- Errors by prefix: operation_not_found, reconciliation_invalid (invalid_parameter_value),
-- hold_not_metered.
CREATE FUNCTION record_reconciliation(p_operation uuid, p_amount_num numeric, p_amount_den numeric,
  p_level text, p_source_ref text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org uuid := public.app_current_org_id();
  o public.model_operations%ROWTYPE;
  r public.cost_reservations%ROWTYPE;
  num numeric := p_amount_num;
  den numeric := p_amount_den;
  g numeric;
  t timestamptz;
BEGIN
  IF org IS NULL THEN
    RAISE EXCEPTION 'operation_not_found: no org in the session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF num IS NULL OR den IS NULL OR num <> trunc(num) OR den <> trunc(den) OR num < 0 OR den <= 0
     OR btrim(coalesce(p_level, '')) = '' OR btrim(coalesce(p_source_ref, '')) = '' THEN
    RAISE EXCEPTION 'reconciliation_invalid: an amount of 0 or more as integers num/den, a level and a source are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM 1 FROM public.budgets bu
    JOIN public.cost_reservations cr ON cr.budget_id = bu.id
    WHERE cr.operation_id = p_operation AND cr.org_id = org FOR UPDATE OF bu;
  SELECT * INTO r FROM public.cost_reservations cr
    WHERE cr.operation_id = p_operation AND cr.org_id = org FOR UPDATE;
  IF FOUND THEN
    SELECT * INTO o FROM public.model_operations x
      WHERE x.id = p_operation AND x.org_id = org AND x.kind = 'generate';
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'operation_not_found: no such operation' USING ERRCODE = 'check_violation';
  END IF;
  IF r.status <> 'METERED' THEN
    RAISE EXCEPTION 'hold_not_metered: the hold is %', r.status USING ERRCODE = 'check_violation';
  END IF;
  IF num = 0 THEN
    den := 1;
  ELSE
    g := gcd(num, den);
    num := div(num, g);
    den := div(den, g);
  END IF;
  t := clock_timestamp();
  INSERT INTO public.cost_entries (id, org_id, operation_id, kind, amount_num, amount_den, currency,
      source_ref, level, occurred_at)
    VALUES (gen_random_uuid(), org, o.id, 'reconciled', num, den,
      (SELECT pv.currency FROM public.price_versions pv WHERE pv.id = o.price_version_id),
      p_source_ref, p_level, t);
  INSERT INTO public.cost_events (id, org_id, operation_id, from_status, to_status, occurred_at)
    VALUES (gen_random_uuid(), org, o.id, 'METERED', 'RECONCILED', t);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION record_reconciliation(uuid, numeric, numeric, text, text)
  FROM PUBLIC, levyrail_auth, levyrail_app;
