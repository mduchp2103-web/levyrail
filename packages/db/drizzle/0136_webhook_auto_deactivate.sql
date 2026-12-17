CREATE INDEX "outbox_deliveries_endpoint_recorded_idx" ON "outbox_deliveries" USING btree ("endpoint_id","recorded_at" DESC NULLS LAST);
--> statement-breakpoint
-- ADR-028 §2.5 "A failing endpoint stops", AC-D6: after 50 deliveries in a row of one endpoint that
-- end `failed` or `unknown`, counted from the endpoint's latest `created` or `activated` event, the
-- endpoint is switched off with a `webhook_endpoint_events` row of the kind `auto_deactivated` (no
-- user). The app role can only read that table and cannot update `webhook_endpoints.active`, so a
-- SECURITY DEFINER function does both, in one transaction (rule 3), under the org's endpoint lock
-- that `create_webhook_endpoint` and `set_webhook_endpoint_active` take (0124).
--
-- Counted: the current row of each (event, endpoint) pair (the highest `seq`) in a final state
-- (`delivered`, `failed`, `unknown`), newest first, the latest 50. Not counted: a ping
-- (`webhook.ping`), a delivery closed `endpoint_inactive`, a pair that a person's resend has made
-- pending again (its current row is not final), anything recorded before the latest `created` or
-- `activated` event. One `delivered` among the latest 50 keeps the endpoint on.
-- Only the worker role may call it (the API role cannot: the endpoint comes from an id, not from a
-- credential). The index below lets the count read the endpoint's newest rows instead of the table,
-- because the count runs under the org lock after every failed or unknown delivery.
-- `since` is the database clock and `recorded_at` is the sender's clock: a sender clock that runs ahead
-- can count a few seconds of failures that precede a person's switch-on (ADR-028 §2.5 note).
CREATE FUNCTION stop_failing_webhook_endpoint(p_endpoint uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid;
  e public.webhook_endpoints%ROWTYPE;
  since timestamptz;
  n integer;
  bad integer;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'webhook endpoints are changed only in a READ COMMITTED transaction'
      USING ERRCODE = 'invalid_transaction_state';
  END IF;
  IF p_endpoint IS NULL THEN
    RAISE EXCEPTION 'stop_failing_webhook_endpoint: an endpoint is required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT w.org_id INTO o FROM public.webhook_endpoints w WHERE w.id = p_endpoint;
  IF o IS NULL THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('webhook_endpoints:' || o::text, 0));
  SELECT * INTO e FROM public.webhook_endpoints w WHERE w.id = p_endpoint FOR UPDATE;
  IF NOT e.active THEN RETURN false; END IF;
  SELECT max(v.occurred_at) INTO since FROM public.webhook_endpoint_events v
   WHERE v.endpoint_id = p_endpoint AND v.kind IN ('created', 'activated');
  SELECT count(*)::integer, (count(*) FILTER (WHERE x.status IN ('failed', 'unknown')))::integer
    INTO n, bad
    FROM (
      SELECT d.status
        FROM public.outbox_deliveries d
        JOIN public.outbox_events ev ON ev.id = d.outbox_event_id
       WHERE d.endpoint_id = p_endpoint
         AND d.status IN ('delivered', 'failed', 'unknown')
         AND d.error IS DISTINCT FROM 'endpoint_inactive'
         AND d.recorded_at > coalesce(since, '-infinity'::timestamptz)
         AND (ev.event ->> 'type') IS DISTINCT FROM 'webhook.ping'
         AND d.seq = (SELECT max(m.seq) FROM public.outbox_deliveries m
                       WHERE m.outbox_event_id = d.outbox_event_id AND m.endpoint_id = d.endpoint_id)
       ORDER BY d.recorded_at DESC, d.seq DESC
       LIMIT 50
    ) x;
  IF n < 50 OR bad < 50 THEN RETURN false; END IF;
  PERFORM set_config('levyrail.webhook_active', 'on', true);
  UPDATE public.webhook_endpoints SET active = false WHERE id = p_endpoint;
  PERFORM set_config('levyrail.webhook_active', 'off', true);
  INSERT INTO public.webhook_endpoint_events (id, org_id, endpoint_id, kind, occurred_at, user_id)
    VALUES (gen_random_uuid(), o, p_endpoint, 'auto_deactivated', statement_timestamp(), NULL);
  RETURN true;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION stop_failing_webhook_endpoint(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION stop_failing_webhook_endpoint(uuid) TO levyrail_worker;
