-- ADR-028 §2.2 and §6 step 5: the outbox events of the action ledger. An event is stored by a trigger
-- in the transaction that writes the ledger row, so it exists if and only if that row does (hard
-- rule 3), whichever code path wrote it (AC-E2): `action_events` for the authorization, execution
-- and verification states, and the insert of an action decided REQUIRE_APPROVAL for the request.
--
-- Only when someone listens (AC-E1): a row is stored only if the org has an active endpoint whose
-- `event_types` lists the type exactly (never a `*`: a new type reaches no endpoint that did not ask
-- for it), and one pending delivery is written for each such endpoint. The stored event holds ids
-- and states only (§2.3): schema, id, type, occurred_at, action_id, action_type, state. The
-- `receipt_url` is added by the sender. The event id is deterministic and the unique key
-- (org_id, event id) of `outbox_events` makes a repeat store nothing.
--
-- SECURITY DEFINER: the writers of the ledger run as the app, the worker or the owner, and this one
-- path stores the events of the ledger whoever wrote the row (the grants of `enqueueEvent` on the
-- outbox are unchanged here). The function takes no argument, reads the row that fired it and
-- nothing else, fails closed on any other table, and has a fixed search_path.
CREATE FUNCTION webhook_event_from_ledger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  typ text;
  prefix text;
  eid text;
  st text;
  occurred timestamptz;
  a_type text;
  sbx boolean;
  act uuid;
  at timestamptz := statement_timestamp();
BEGIN
  IF TG_TABLE_NAME = 'action_events' THEN
    IF NEW.axis = 'authorization' AND NEW.to_status IN
         ('AUTHORIZED', 'DENIED', 'REJECTED', 'EXPIRED', 'CANCELLED', 'INVALIDATED') THEN
      typ := 'action.authorization'; prefix := 'authorization';
    ELSIF NEW.axis = 'execution' AND NEW.to_status IN ('SUCCEEDED', 'FAILED', 'UNKNOWN') THEN
      typ := 'action.execution'; prefix := 'execution';
    ELSIF NEW.axis = 'verification' AND NEW.to_status IN ('VERIFIED', 'FAILED', 'UNKNOWN') THEN
      typ := 'action.verification'; prefix := 'verification';
    ELSE
      RETURN NULL;
    END IF;
    eid := prefix || ':' || NEW.id::text;
    act := NEW.action_id;
    st := NEW.to_status;
    occurred := NEW.occurred_at;
  ELSIF TG_TABLE_NAME = 'actions' THEN
    -- actions: only an action decided REQUIRE_APPROVAL, the row that asks for a person
    typ := 'action.approval_requested';
    eid := 'approval:' || NEW.id::text;
    act := NEW.id;
    st := 'PENDING';
    occurred := NEW.created_at;
  ELSE
    RAISE EXCEPTION 'webhook_event_from_ledger is a trigger of action_events and actions only'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.webhook_endpoints w
     WHERE w.org_id = NEW.org_id AND w.active AND typ = ANY (w.event_types)) THEN
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'action_events' THEN
    SELECT a.type, a.sandbox INTO a_type, sbx FROM public.actions a
     WHERE a.id = act AND a.org_id = NEW.org_id;
  ELSE
    a_type := NEW.type;
    sbx := NEW.sandbox;
  END IF;
  -- A sandbox action stores no event (ADR-014: nothing outside the account hears of a test, and
  -- the body has no field that tells a receiver it is one).
  IF sbx IS DISTINCT FROM false THEN
    RETURN NULL;
  END IF;
  -- One statement for the event and its deliveries: one snapshot of the endpoints, so an endpoint
  -- switched off meanwhile cannot leave an event with no delivery. A repeat (the same id) stores
  -- nothing and gives no deliveries.
  WITH t AS (
    SELECT w.id FROM public.webhook_endpoints w
     WHERE w.org_id = NEW.org_id AND w.active AND typ = ANY (w.event_types)),
  e AS (
    INSERT INTO public.outbox_events (id, org_id, event, created_at)
      SELECT gen_random_uuid(), NEW.org_id, jsonb_build_object(
        'schema', 'levyrail.webhook.v1',
        'id', eid,
        'type', typ,
        'occurred_at', to_char(occurred AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'action_id', act,
        'action_type', a_type,
        'state', st), at
       WHERE EXISTS (SELECT 1 FROM t)
      ON CONFLICT (org_id, ((event ->> 'id'))) DO NOTHING
      RETURNING id)
  INSERT INTO public.outbox_deliveries (id, org_id, outbox_event_id, endpoint_id, seq, attempt,
      status, next_attempt_at, recorded_at)
    SELECT gen_random_uuid(), NEW.org_id, e.id, t.id, 0, 0, 'pending', at, at FROM e CROSS JOIN t;
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION webhook_event_from_ledger() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER action_events_webhook AFTER INSERT ON "action_events"
  FOR EACH ROW WHEN (
    (NEW.axis = 'authorization' AND NEW.to_status IN
       ('AUTHORIZED', 'DENIED', 'REJECTED', 'EXPIRED', 'CANCELLED', 'INVALIDATED'))
    OR (NEW.axis IN ('execution', 'verification')
        AND NEW.to_status IN ('SUCCEEDED', 'VERIFIED', 'FAILED', 'UNKNOWN')))
  EXECUTE FUNCTION webhook_event_from_ledger();
--> statement-breakpoint
CREATE TRIGGER actions_webhook_approval AFTER INSERT ON "actions"
  FOR EACH ROW WHEN (NEW.policy_decision = 'REQUIRE_APPROVAL' AND NOT NEW.sandbox)
  EXECUTE FUNCTION webhook_event_from_ledger();
