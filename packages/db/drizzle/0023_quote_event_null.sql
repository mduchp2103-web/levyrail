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
