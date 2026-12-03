-- LEV-012 S4b (docs/lev-012/spec.md §6.1; ADR-004b §2; ADR-007 §2.2 steps 2–3). The first two
-- write paths of the cost axis. The runtime role still has no INSERT on cost_events: it moves a
-- hold only through these functions. Each takes the org from app.org_id (never an argument),
-- locks the budget and then the reservation (the order of the reserve step and of
-- apply_cost_event), and writes one cost event. An operation of another tenant looks exactly
-- like an unknown one.
--
-- start_call: RESERVED → PENDING. Errors (check_violation unless noted), by message prefix:
--   operation_not_found  no such operation for this org (or no org in the session:
--                        insufficient_privilege);
--   hold_not_reserved    the hold already left RESERVED (a second call);
--   hold_expired         the hold has expired on the wall clock, even when the transaction
--                        began before expiry;
--   budget_blocked       the budget is blocked.
CREATE FUNCTION start_call(p_operation uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org uuid := public.app_current_org_id();
  b public.budgets%ROWTYPE;
  r public.cost_reservations%ROWTYPE;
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
--> statement-breakpoint
-- release_hold: RESERVED → RELEASED with a non-blank reason. Returns false and writes nothing
-- when the hold is already released (two concurrent releases: the second waits for the budget
-- lock, then reads RELEASED → one event, one released_at). Refused for PENDING, METERED and
-- RECONCILED (hold_not_reserved): an unknown outcome keeps its hold.
CREATE FUNCTION release_hold(p_operation uuid, p_reason text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org uuid := public.app_current_org_id();
  r public.cost_reservations%ROWTYPE;
BEGIN
  IF org IS NULL THEN
    RAISE EXCEPTION 'operation_not_found: no org in the session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Not blank: at least one character that is not white space (Unicode spaces too, as the note
  -- of an operator decision in 0022).
  IF regexp_replace(coalesce(p_reason, ''), '[[:space:]\u00a0\u2000-\u200b\u3000]', '', 'g') = '' THEN
    RAISE EXCEPTION 'release_hold: a reason is required' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM 1 FROM public.budgets bu
    JOIN public.cost_reservations cr ON cr.budget_id = bu.id
    WHERE cr.operation_id = p_operation AND cr.org_id = org FOR UPDATE OF bu;
  SELECT * INTO r FROM public.cost_reservations cr
    WHERE cr.operation_id = p_operation AND cr.org_id = org FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'operation_not_found: no such operation' USING ERRCODE = 'check_violation';
  END IF;
  IF r.status = 'RELEASED' THEN
    RETURN false;
  END IF;
  IF r.status <> 'RESERVED' THEN
    RAISE EXCEPTION 'hold_not_reserved: the hold is %', r.status USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO public.cost_events (id, org_id, operation_id, from_status, to_status, reason, occurred_at)
    VALUES (gen_random_uuid(), org, p_operation, 'RESERVED', 'RELEASED', p_reason, clock_timestamp());
  RETURN true;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION start_call(uuid), release_hold(uuid, text) FROM PUBLIC, levyrail_auth;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION start_call(uuid), release_hold(uuid, text) TO levyrail_app;
--> statement-breakpoint
-- The mirror on the authorization axis (spec §6.1, ADR-007 §2.2 step 2): when a delegated action
-- is DENIED, REJECTED, CANCELLED or EXPIRED at commit, its hold is not RESERVED: it was released
-- in the same transaction. A hold that already left RESERVED (a token was issued: PENDING and
-- later) is untouched. Checked at commit, whoever changed the action.
CREATE FUNCTION check_action_hold_released() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  s text;
BEGIN
  SELECT a.authorization_status INTO s FROM public.actions a WHERE a.id = NEW.id;
  IF s IN ('DENIED', 'REJECTED', 'CANCELLED', 'EXPIRED') AND EXISTS (
       SELECT 1 FROM public.model_operations o
         JOIN public.cost_reservations cr ON cr.operation_id = o.id
         WHERE o.action_id = NEW.id AND cr.status = 'RESERVED') THEN
    RAISE EXCEPTION 'action %: it is % and its hold is still RESERVED (release it in the same transaction)',
      NEW.id, s USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION check_action_hold_released() FROM PUBLIC;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER actions_hold_released AFTER INSERT OR UPDATE ON "actions"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.execution_mode = 'delegated')
  EXECUTE FUNCTION check_action_hold_released();
