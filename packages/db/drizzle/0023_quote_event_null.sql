-- Issue #160 (independent review of #161): the first event of a quote has prev = NULL, so a branch
-- (prev = 'x' AND …) is NULL and `IF NOT (… OR NULL)` let any first state through. The whole
-- condition is now NULL-safe (IS NOT TRUE). The tax-quote code moves to archive/ in LEV-005a; its
-- tables stay, so the guard is fixed here.
CREATE OR REPLACE FUNCTION check_quote_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  q tax_quotes%ROWTYPE;
  prev text;
  prev_seq integer;
  bound_count integer;
BEGIN
  SELECT * INTO q FROM tax_quotes WHERE quote_id = NEW.quote_id FOR UPDATE;
  IF q.org_id IS DISTINCT FROM NEW.org_id THEN PERFORM reject_cross_org('quote_id'); END IF;
  SELECT state, seq INTO prev, prev_seq FROM quote_events
    WHERE quote_id = NEW.quote_id ORDER BY seq DESC LIMIT 1;
  NEW.seq := coalesce(prev_seq, 0) + 1;
  IF (
    (prev IS NULL AND NEW.state = 'created') OR
    (prev = 'created' AND NEW.state IN ('validated', 'voided')) OR
    (prev = 'validated' AND NEW.state IN ('issued', 'voided')) OR
    (prev = 'issued' AND NEW.state IN ('bound', 'expired', 'voided')) OR
    (prev = 'bound' AND NEW.state IN ('bound', 'consumed', 'voided'))
  ) IS NOT TRUE THEN
    RAISE EXCEPTION 'quote %: % → % is not allowed', NEW.quote_id, coalesce(prev, '(none)'), NEW.state
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state = 'bound' THEN
    IF NEW.occurred_at > q.expires_at THEN
      RAISE EXCEPTION 'quote %: cannot bind after it expired', NEW.quote_id USING ERRCODE = 'check_violation';
    END IF;
    SELECT count(*) INTO bound_count FROM quote_events WHERE quote_id = NEW.quote_id AND state = 'bound';
    IF bound_count >= coalesce(q.max_uses, 1) THEN
      RAISE EXCEPTION 'quote %: already bound % time(s) (% use)', NEW.quote_id, bound_count, q.use_policy
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- Same slip in check_quote_binding (independent review of 0023 at 6d7712d): with no event,
-- state_now is NULL, the condition NULL, and a 'bound' binding was accepted for a quote that never
-- reached issued. The admission rule is now one NULL-safe condition.
CREATE OR REPLACE FUNCTION check_quote_binding() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  q tax_quotes%ROWTYPE;
  state_now text;
  bound_count integer;
BEGIN
  SELECT * INTO q FROM tax_quotes WHERE quote_id = NEW.quote_id FOR UPDATE;
  IF q.org_id IS DISTINCT FROM NEW.org_id THEN PERFORM reject_cross_org('quote_id'); END IF;
  IF (SELECT org_id FROM transactions WHERE id = NEW.transaction_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM reject_cross_org('transaction_id');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM tax_quote_options o WHERE o.quote_id = NEW.quote_id AND o.option_index = NEW.option_index) THEN
    RAISE EXCEPTION 'quote %: no option %', NEW.quote_id, NEW.option_index USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.result = 'bound' THEN
    SELECT state INTO state_now FROM quote_events WHERE quote_id = NEW.quote_id ORDER BY seq DESC LIMIT 1;
    SELECT count(*) INTO bound_count FROM quote_bindings WHERE quote_id = NEW.quote_id AND result = 'bound';
    IF ((state_now = 'issued' OR (state_now = 'bound' AND q.use_policy = 'multi_use'))
        AND bound_count < coalesce(q.max_uses, 1)
        AND NEW.checked_at <= q.expires_at) IS NOT TRUE THEN
      RAISE EXCEPTION 'quote %: cannot be bound (state %, % binding(s), expires %)',
        NEW.quote_id, coalesce(state_now, '(none)'), bound_count, q.expires_at USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
