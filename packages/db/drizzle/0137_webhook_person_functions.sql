-- ADR-028 §2.5, §2.6, step 3 (the rest): the database half of the "send a test" and "resend"
-- buttons, and the deliveries list. Each is SECURITY DEFINER, for the org the app set from the
-- credential (app_org_visible), never one from a body (rule 2). The routes are C2's.
-- * webhook_endpoint_events needs nothing: SELECT and its tenant policy are 0012's.
--
-- The shared check of the two writes, as in create_webhook_endpoint and
-- set_webhook_endpoint_active (0124): READ COMMITTED (the lock below must be followed by a fresh
-- snapshot), the endpoint visible to the session (else no_data_found, as for an unknown id), and a
-- person with role admin or owner of exactly its org (ADR-028 §2.1).
CREATE FUNCTION webhook_person_endpoint(p_endpoint uuid, p_user uuid) RETURNS public.webhook_endpoints
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  e public.webhook_endpoints%ROWTYPE;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'webhook deliveries are changed only in a READ COMMITTED transaction'
      USING ERRCODE = 'invalid_transaction_state';
  END IF;
  SELECT w.* INTO e FROM public.webhook_endpoints w WHERE w.id = p_endpoint;
  IF e.id IS NULL OR NOT public.app_org_visible(e.org_id)
     OR EXISTS (SELECT 1 FROM public.org_content_erasures x WHERE x.org_id = e.org_id) THEN
    RAISE EXCEPTION 'webhook endpoint % not found', p_endpoint USING ERRCODE = 'no_data_found';
  END IF;
  IF p_user IS NULL OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_user AND u.org_id = e.org_id) THEN
    RAISE EXCEPTION 'cross-organization reference refused: user_id' USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_user AND u.person_id IS NOT NULL
                   AND u.role IN ('admin', 'owner')) THEN
    RAISE EXCEPTION 'webhook deliveries are tested and resent only by a person with role admin or owner'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN e;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION webhook_person_endpoint(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
-- "Send a test" (§2.6): one webhook.ping event (§2.2, §2.3: schema, id `ping:<fresh UUID>`, type,
-- occurred_at; nothing else) and exactly one pending delivery, to this endpoint only, whether or
-- not it lists the type (it never does). A switched-off endpoint: P0001 `endpoint_inactive`, and
-- nothing is written. Returns the event id.
CREATE FUNCTION send_webhook_ping(p_endpoint uuid, p_user uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  e public.webhook_endpoints%ROWTYPE := public.webhook_person_endpoint(p_endpoint, p_user);
  at timestamptz := statement_timestamp();
  ev uuid := gen_random_uuid();
  id text := 'ping:' || gen_random_uuid()::text;
BEGIN
  -- the switch takes this lock (0124): a ping never lands beside a switch-off it did not see
  PERFORM pg_advisory_xact_lock(hashtextextended('webhook_endpoints:' || e.org_id::text, 0));
  IF NOT (SELECT w.active FROM public.webhook_endpoints w WHERE w.id = e.id) THEN
    RAISE EXCEPTION 'endpoint_inactive' USING ERRCODE = 'raise_exception';
  END IF;
  INSERT INTO public.outbox_events (id, org_id, event, created_at)
    VALUES (ev, e.org_id, jsonb_build_object(
      'schema', 'levyrail.webhook.v1',
      'id', id,
      'type', 'webhook.ping',
      'occurred_at', to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')), at);
  INSERT INTO public.outbox_deliveries (id, org_id, outbox_event_id, endpoint_id, seq, attempt,
      status, next_attempt_at, recorded_at)
    VALUES (gen_random_uuid(), e.org_id, ev, e.id, 0, 0, 'pending', at, at);
  RETURN id;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION send_webhook_ping(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION send_webhook_ping(uuid, uuid) TO levyrail_app;
--> statement-breakpoint
-- A person's resend (§2.5): for a pair (event id of §2.2, endpoint) whose current row is `failed`
-- or `unknown`, one `pending` row at the next seq, attempt 0, with the person. It keeps the
-- webhook-id (the event is the same). 'resent', or 'not_resendable' for any other current state;
-- of two concurrent presses one is 'resent' and the other 'not_resendable' (a lock on the pair,
-- then a fresh read). No delivery row of the pair, or an event of another org: no_data_found.
-- It is the only way an `unknown` is sent again (rule 5: a person decides).
CREATE FUNCTION resend_webhook_delivery(p_event_id text, p_endpoint uuid, p_user uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  e public.webhook_endpoints%ROWTYPE := public.webhook_person_endpoint(p_endpoint, p_user);
  ev uuid;
  d public.outbox_deliveries%ROWTYPE;
BEGIN
  SELECT o.id INTO ev FROM public.outbox_events o
   WHERE o.org_id = e.org_id AND o.event ->> 'id' = p_event_id;
  IF ev IS NULL THEN
    RAISE EXCEPTION 'webhook delivery not found' USING ERRCODE = 'no_data_found';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('outbox_pair:' || ev::text || ':' || e.id::text, 0));
  SELECT x.* INTO d FROM public.outbox_deliveries x
   WHERE x.outbox_event_id = ev AND x.endpoint_id = e.id ORDER BY x.seq DESC LIMIT 1;
  IF d.id IS NULL THEN
    RAISE EXCEPTION 'webhook delivery not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF d.status NOT IN ('failed', 'unknown') THEN
    RETURN 'not_resendable';
  END IF;
  BEGIN
    INSERT INTO public.outbox_deliveries (id, org_id, outbox_event_id, endpoint_id, seq, attempt,
        status, next_attempt_at, recorded_at, resent_by_user_id)
      VALUES (gen_random_uuid(), e.org_id, ev, e.id, d.seq + 1, 0, 'pending', statement_timestamp(),
              statement_timestamp(), p_user);
  EXCEPTION WHEN unique_violation THEN
    -- the worker's own late row at this seq (the claim's guard): the state moved, not resendable
    RETURN 'not_resendable';
  END;
  RETURN 'resent';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION resend_webhook_delivery(text, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION resend_webhook_delivery(text, uuid, uuid) TO levyrail_app;
--> statement-breakpoint
-- The deliveries list (§2.6): the current row of each (event, endpoint) pair of the session's org,
-- newest first by the event's stored time, then the event id, then the endpoint id; filtered by
-- endpoint and by current state; a page of p_limit (1 to 100) after the cursor (the last row's
-- three keys, all null for the first page). `error` is closed, with blocked_host,
-- blocked_address and dns shown as one, destination_refused (§2.6). No body, URL or secret.
CREATE FUNCTION webhook_delivery_states(p_endpoint uuid, p_state text, p_limit int,
  p_after_at timestamptz, p_after_event text, p_after_endpoint uuid)
RETURNS TABLE (event_id text, event_type text, endpoint_id uuid, state text, attempt int,
  last_status int, error text, occurred_at timestamptz, next_attempt_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
BEGIN
  IF o IS NULL THEN
    RAISE EXCEPTION 'webhook deliveries: no organization in this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100
     OR num_nulls(p_after_at, p_after_event, p_after_endpoint) NOT IN (0, 3) THEN
    RAISE EXCEPTION 'webhook deliveries: a limit of 1 to 100 and a whole cursor or none'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN QUERY
  WITH cur AS (
    SELECT DISTINCT ON (x.outbox_event_id, x.endpoint_id) x.*
      FROM public.outbox_deliveries x
     WHERE x.org_id = o AND (p_endpoint IS NULL OR x.endpoint_id = p_endpoint)
     ORDER BY x.outbox_event_id, x.endpoint_id, x.seq DESC
  )
  SELECT v.event ->> 'id', v.event ->> 'type', c.endpoint_id, c.status, c.attempt, c.status_code,
         CASE WHEN c.error IN ('blocked_host', 'blocked_address', 'dns') THEN 'destination_refused'
              ELSE c.error END,
         v.created_at, c.next_attempt_at
    FROM cur c JOIN public.outbox_events v ON v.id = c.outbox_event_id AND v.org_id = o
   WHERE (p_state IS NULL OR c.status = p_state)
     AND (p_after_at IS NULL
          OR (v.created_at, v.event ->> 'id', c.endpoint_id) < (p_after_at, p_after_event, p_after_endpoint))
   ORDER BY v.created_at DESC, v.event ->> 'id' DESC, c.endpoint_id DESC
   LIMIT p_limit;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION webhook_delivery_states(uuid, text, int, timestamptz, text, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION webhook_delivery_states(uuid, text, int, timestamptz, text, uuid) TO levyrail_app;
