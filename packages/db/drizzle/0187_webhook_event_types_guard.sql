-- ADR-028 §2.2 (#2452 part B): an endpoint lists only types of the closed set. A BEFORE INSERT OR
-- UPDATE OF event_types trigger refuses a type off the list, `*` and `webhook.ping` (23514), not a
-- NOT VALID CHECK: PostgreSQL checks such a CHECK on every update of an old row, which would stop
-- erasure (0068, 0151), the switch (0124) and the automatic stop (0136) of an endpoint of the old
-- shape. A row of the old shape stays readable and is never refused unless its types are written.
-- SECURITY DEFINER: the list function has no grant, and the guard runs for every writer.
-- The list is one SQL function, held equal to WEBHOOK_EVENT_TYPES (packages/contracts) by a test.
CREATE FUNCTION webhook_event_types() RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT ARRAY['action.approval_requested', 'action.authorization', 'action.execution',
               'action.verification', 'action.verification_mismatch', 'kill_switch.changed']::text[];
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION webhook_event_types() FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION webhook_endpoints_event_types_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  off text[];
BEGIN
  SELECT coalesce(pg_catalog.array_agg(t ORDER BY t), '{}') INTO off
    FROM pg_catalog.unnest(NEW.event_types) t
   WHERE t IS NULL OR NOT (t = ANY (public.webhook_event_types()));
  IF pg_catalog.cardinality(off) > 0 THEN
    RAISE EXCEPTION 'webhook_endpoints: event types off the list: %', off
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER webhook_endpoints_event_types BEFORE INSERT OR UPDATE OF event_types ON "webhook_endpoints"
  FOR EACH ROW EXECUTE FUNCTION webhook_endpoints_event_types_guard();
