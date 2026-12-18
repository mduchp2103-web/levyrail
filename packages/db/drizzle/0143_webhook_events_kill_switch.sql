-- ADR-028 §2.2 and §6 step 5, second half: the outbox event of a kill switch. A row of
-- `kill_switches` (append-only, one per change) stores `kill_switch.changed` in the transaction
-- that writes it, so the event exists if and only if the change does (hard rule 3), whichever
-- setter wrote the row (set_kill_switch for an org or a key, set_global_kill_switch for the
-- operator).
--
-- Which orgs (AC-E1, AC-E4): an `org` or `api_key` switch reaches the org of the row. A `global`
-- switch reaches every org it covers, that is every org, as one event each: the id is
-- `kill_switch:<switch row id>:<org id>`, so two orgs with the same receiver URL get two
-- distinct `webhook-id`s, and the body of one never holds the other's org id. An org is
-- reached only if it has an active endpoint that lists `kill_switch.changed` (exactly, never
-- `*`): the rest store nothing. One pending delivery per such endpoint, in that org.
--
-- SECURITY DEFINER: the setters run as the app or the owner, and the global one reaches orgs
-- the caller does not belong to. The function takes no argument, reads the row that fired it
-- and the endpoint list, writes only the two outbox tables, fails closed on any other table,
-- and has a fixed search_path.
CREATE FUNCTION webhook_event_from_kill_switch() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid;
  ev uuid;
  at timestamptz := statement_timestamp();
BEGIN
  IF TG_TABLE_NAME <> 'kill_switches' THEN
    RAISE EXCEPTION 'webhook_event_from_kill_switch is a trigger of kill_switches only'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  FOR o IN
    SELECT DISTINCT w.org_id FROM public.webhook_endpoints w
     WHERE w.active AND 'kill_switch.changed' = ANY (w.event_types)
       AND (NEW.scope = 'global' OR w.org_id = NEW.org_id)
     ORDER BY w.org_id
  LOOP
    ev := NULL;
    INSERT INTO public.outbox_events (id, org_id, event, created_at)
      VALUES (gen_random_uuid(), o, jsonb_build_object(
        'schema', 'levyrail.webhook.v1',
        'id', 'kill_switch:' || NEW.id::text || ':' || o::text,
        'type', 'kill_switch.changed',
        'occurred_at', to_char(NEW.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'kill_switch_id', NEW.id,
        'scope', NEW.scope,
        'state', NEW.state), at)
      ON CONFLICT (org_id, ((event ->> 'id'))) DO NOTHING
      RETURNING id INTO ev;
    IF ev IS NOT NULL THEN
      INSERT INTO public.outbox_deliveries (id, org_id, outbox_event_id, endpoint_id, seq, attempt,
          status, next_attempt_at, recorded_at)
        SELECT gen_random_uuid(), o, ev, w.id, 0, 0, 'pending', at, at
          FROM public.webhook_endpoints w
         WHERE w.org_id = o AND w.active AND 'kill_switch.changed' = ANY (w.event_types);
    END IF;
  END LOOP;
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION webhook_event_from_kill_switch() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER kill_switches_webhook AFTER INSERT ON "kill_switches"
  FOR EACH ROW EXECUTE FUNCTION webhook_event_from_kill_switch();
