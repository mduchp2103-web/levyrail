-- F2-c3, first half (docs/debut/f2-chat-approval-spec.md §5; interface on #278, 7581052496): an
-- alert enters the chat queue in the transaction of its cause (hard rule 3). No new table: the
-- rows are chat_deliveries of 0077, and claim_chat_deliveries of 0078 already knows the three
-- alert kinds (it closes a row `destination_gone` when the destination no longer lists the event).
--
-- One row per notification_destinations row of the org that is enabled and lists the event, due
-- at once, for one hour ("alerts are retried 5 times within an hour, then failed"). The unique
-- key (kind, source_id, channel, destination) makes a second insert of one cause write nothing.
--   anomaly_alert          source = the anomaly_alerts row
--   verification_mismatch  source = the verification_mismatches row
--   kill_switch_on         source = the kill_switches row; scope org or api_key, set by a person
--                          or by the system. Not a global switch (it has no org) and not an
--                          operator's (the account lock and the erasure are not the org's news;
--                          the claim refuses a locked org anyway).
-- Sandbox never reaches a person's chat (ADR-014): a mismatch of a sandbox action queues nothing.
-- An anomaly alert is never about sandbox: scan_org_anomalies skips sandbox keys and budgets
-- (0092), and the one alert that names an action, x402_report_mismatch, is of a type a sandbox
-- key cannot propose (ADR-014 §2.4).
--
-- Nothing here can fail the cause: the function only inserts rows that satisfy the table's own
-- constraints, from rows the destination functions wrote.
CREATE FUNCTION enqueue_chat_alerts(p_org uuid, p_kind text, p_source uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  t timestamptz := clock_timestamp();
  n integer;
BEGIN
  IF p_org IS NULL OR p_source IS NULL
     OR p_kind IS NULL OR p_kind NOT IN ('anomaly_alert', 'kill_switch_on', 'verification_mismatch') THEN
    RAISE EXCEPTION 'enqueue_chat_alerts: an org, an alert kind and a source' USING ERRCODE = 'check_violation';
  END IF;
  WITH made AS (
    INSERT INTO public.chat_deliveries
        (id, org_id, kind, channel, destination, source_id, prompt_id, status, attempt,
         created_at, expires_at, next_attempt_at)
      SELECT gen_random_uuid(), p_org, p_kind, d.channel, d.destination, p_source, NULL,
             'pending', 0, t, t + interval '1 hour', t
        FROM public.notification_destinations d
       WHERE d.org_id = p_org AND d.enabled AND p_kind = ANY (d.events)
      ON CONFLICT (kind, source_id, channel, destination) DO NOTHING
      RETURNING 1
  )
  SELECT count(*) INTO n FROM made;
  RETURN n;
END
$$;
--> statement-breakpoint
CREATE FUNCTION queue_anomaly_alert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM public.enqueue_chat_alerts(NEW.org_id, 'anomaly_alert', NEW.id);
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE FUNCTION queue_mismatch_alert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.actions a
              WHERE a.id = NEW.action_id AND a.org_id = NEW.org_id AND a.sandbox) THEN
    RETURN NULL;
  END IF;
  PERFORM public.enqueue_chat_alerts(NEW.org_id, 'verification_mismatch', NEW.id);
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE FUNCTION queue_switch_on_alert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.state = 'on' AND NEW.scope IN ('org', 'api_key') AND NEW.org_id IS NOT NULL
     AND NEW.actor_kind IN ('user', 'system') THEN
    PERFORM public.enqueue_chat_alerts(NEW.org_id, 'kill_switch_on', NEW.id);
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER anomaly_alerts_queue_chat AFTER INSERT ON "anomaly_alerts"
  FOR EACH ROW EXECUTE FUNCTION queue_anomaly_alert();
--> statement-breakpoint
CREATE TRIGGER verification_mismatches_queue_chat AFTER INSERT ON "verification_mismatches"
  FOR EACH ROW EXECUTE FUNCTION queue_mismatch_alert();
--> statement-breakpoint
CREATE TRIGGER kill_switches_queue_chat AFTER INSERT ON "kill_switches"
  FOR EACH ROW EXECUTE FUNCTION queue_switch_on_alert();
--> statement-breakpoint
-- What the worker may say about the switch of a kill_switch_on alert. A tenant does not read a
-- `system` row of kill_switches (policy of 0042), so the sender, which reads as the org, asks
-- here. Only a switch that can have an alert is answered, and never who the operator was: the
-- scope, who set it by kind, the key for an api_key switch, and when. Another org's id is no row.
CREATE FUNCTION chat_alert_switch(p_switch uuid)
RETURNS TABLE (scope text, actor_kind text, api_key_id uuid, occurred_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT k.scope, k.actor_kind, k.api_key_id, k.occurred_at
    FROM public.kill_switches k
   WHERE k.id = p_switch AND k.org_id = public.app_current_org_id()
     AND k.state = 'on' AND k.scope IN ('org', 'api_key') AND k.actor_kind IN ('user', 'system')
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION enqueue_chat_alerts(uuid, text, uuid), queue_anomaly_alert(),
  queue_mismatch_alert(), queue_switch_on_alert(), chat_alert_switch(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION chat_alert_switch(uuid) TO levyrail_app;
