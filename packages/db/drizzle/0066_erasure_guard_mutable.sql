-- LEV-010 slice L2b (ADR-010 §2.8 point 2; docs/lev-010/spec-erasure.md §3 "Mutable tenant
-- content"): the write guard of 0065 on the four remaining content tables.
-- * idempotency_keys.response_body is written by an UPDATE (the response is stored when the
--   work is done), so its guard runs on INSERT and on UPDATE: a response completed after the
--   erasure, for a key begun before it, is stored as the tombstone.
-- * outbox_events and outbox_deliveries are append-only (0012), so INSERT is the only write.
--   An event must keep its id and type (outbox_events_cloudevent_shape, and the unique event
--   id that makes a second enqueue a duplicate): the guard keeps those two and drops the rest.
--   A delivery error is text of the customer's endpoint: the tombstone.
-- * webhook_endpoints: a new endpoint has no meaning after the erasure and is refused. Its only
--   UPDATE is `active` (guard_webhook_endpoints), which holds no content.
CREATE FUNCTION erasure_guard_outbox_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF public.erasure_pass(NEW.org_id) IS NULL THEN
    RETURN NEW;
  END IF;
  NEW.event := jsonb_build_object('erased', true, 'id', NEW.event -> 'id', 'type', NEW.event -> 'type');
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION erasure_guard_outbox_event() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "outbox_events"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard_outbox_event();
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "outbox_deliveries"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('tombstone', 'error');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT OR UPDATE ON "idempotency_keys"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('tombstone', 'response_body');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "webhook_endpoints"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
