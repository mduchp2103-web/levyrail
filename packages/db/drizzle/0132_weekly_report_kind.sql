ALTER TABLE "chat_deliveries" DROP CONSTRAINT "chat_deliveries_kind_known";--> statement-breakpoint
ALTER TABLE "notification_destinations" DROP CONSTRAINT "notification_destinations_shape";--> statement-breakpoint
ALTER TABLE "chat_deliveries" ADD CONSTRAINT "chat_deliveries_kind_known" CHECK ("chat_deliveries"."kind" IN ('approval_pending', 'anomaly_alert', 'kill_switch_on', 'verification_mismatch', 'chat_linked', 'weekly_report'));--> statement-breakpoint
ALTER TABLE "notification_destinations" ADD CONSTRAINT "notification_destinations_shape" CHECK ("notification_destinations"."destination" ~ '^[!-~]{1,254}$' AND cardinality("notification_destinations"."events") BETWEEN 1 AND 4 AND "notification_destinations"."events" <@ ARRAY['anomaly_alert', 'kill_switch_on', 'verification_mismatch', 'weekly_report']::text[] AND ("notification_destinations"."channel" = 'email' OR NOT 'weekly_report' = ANY ("notification_destinations"."events")));
--> statement-breakpoint
-- Hand-written from here. ADR-027 §2.3 and §2.4 items 2 to 4 (PR 027a): the weekly report e-mail
-- is a kind of the chat queue of 0077/0078, not a second queue.
-- * The table checks above: a destination lists one to four events; `weekly_report` only on an
--   `email` destination; the queue knows the kind.
-- * set_notification_settings (body of 0075, the changes are marked 0132) accepts the fourth event,
--   on an email destination only.
-- * weekly_report_orgs() lists the orgs with at least one enabled email destination that lists
--   the event: org ids only.
-- * queue_weekly_report(org) queues the latest closed week (Monday 00:00 to Monday 00:00 UTC) for
--   each such destination of the org: due from Monday 07:00, expiring on Wednesday 07:00 UTC.
--   Outside that window it queues nothing, so a week is never sent late and downtime leaves no
--   backlog. The week is read from the database clock, the same clock as the claim, which takes
--   the week of a claimed row to be the latest closed week at the moment of the claim (§2.3).
--   source_id is derived from the org and the week's Monday, so the queue's unique key allows one
--   row per org, week and address: a second call, from a second worker or run, inserts nothing.
-- * A row stays in the queue's unique key whatever its end: an address removed and added again in
--   the window, or an org unlocked on the Tuesday, gets no second row for that week. That is the
--   safe direction (never two e-mails); the next week is queued as usual.
-- * claim_chat_deliveries (0102) needs no change: its generic branch closes a row whose
--   destination no longer lists the kind as `destination_gone`, and an e-mail is not stopped by
--   the org's chat switch.
-- * Only levyrail_worker runs the two new functions. No new table: erasure already deletes the
--   orgs' chat_deliveries and destinations.
CREATE OR REPLACE FUNCTION set_notification_settings(p_actor_user uuid, p_chat_enabled boolean,
  p_ceiling_micros bigint, p_ceiling_currency text, p_destinations jsonb)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  t timestamptz := clock_timestamp();
  before jsonb;
  want jsonb;
  e jsonb;
  ok boolean;
BEGIN
  IF o IS NULL OR p_actor_user IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_actor_user AND u.org_id = o) THEN
    RAISE EXCEPTION 'notification settings: the actor is not a user of the organization of this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_chat_enabled IS NULL
     OR (p_ceiling_micros IS NULL) <> (p_ceiling_currency IS NULL)
     OR p_ceiling_micros < 0 OR p_ceiling_currency !~ '^[A-Z]{3}$'
     OR p_destinations IS NULL OR jsonb_typeof(p_destinations) <> 'array'
     OR jsonb_array_length(p_destinations) > 20 THEN
    RAISE EXCEPTION 'notification settings: chat on or off, a ceiling of one currency (0 or more) or none, and at most 20 destinations'
      USING ERRCODE = 'check_violation';
  END IF;
  FOR e IN SELECT x FROM jsonb_array_elements(p_destinations) x LOOP
    -- Three steps, so that no function below is ever called on a value of the wrong kind.
    ok := jsonb_typeof(e) = 'object';
    ok := ok AND (SELECT count(*) FROM jsonb_object_keys(e)) = 4
      AND jsonb_typeof(e -> 'channel') IS NOT DISTINCT FROM 'string'
      AND jsonb_typeof(e -> 'destination') IS NOT DISTINCT FROM 'string'
      AND jsonb_typeof(e -> 'enabled') IS NOT DISTINCT FROM 'boolean'
      AND jsonb_typeof(e -> 'events') IS NOT DISTINCT FROM 'array';
    ok := ok AND e ->> 'channel' IN ('telegram', 'slack', 'email')
      AND e ->> 'destination' ~ '^[\x21-\x7e]{1,254}$'
      AND jsonb_array_length(e -> 'events') BETWEEN 1 AND 4
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(e -> 'events') v
                        WHERE jsonb_typeof(v) <> 'string'
                           OR v #>> '{}' NOT IN ('anomaly_alert', 'kill_switch_on', 'verification_mismatch',
                                                 'weekly_report'))
      AND (SELECT count(DISTINCT v) FROM jsonb_array_elements_text(e -> 'events') v)
            = jsonb_array_length(e -> 'events');
    IF NOT ok THEN
      RAISE EXCEPTION 'notification settings: a destination has a channel, a destination, one to four different known events and enabled'
        USING ERRCODE = 'check_violation';
    END IF;
    -- 0132 (ADR-027 §2.4 item 2): the weekly report is an e-mail only.
    IF e ->> 'channel' <> 'email' AND (e -> 'events') ? 'weekly_report' THEN
      RAISE EXCEPTION 'notification settings: weekly_report is for an email destination only'
        USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  -- Normalised: an address in lower case, the events sorted, the request's order kept.
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'channel', x ->> 'channel',
           'destination', CASE WHEN x ->> 'channel' = 'email' THEN lower(x ->> 'destination')
                               ELSE x ->> 'destination' END,
           'events', (SELECT jsonb_agg(v ORDER BY v) FROM jsonb_array_elements_text(x -> 'events') v),
           'enabled', x -> 'enabled', 'ord', ord) ORDER BY ord), '[]'::jsonb)
    INTO want FROM jsonb_array_elements(p_destinations) WITH ORDINALITY a(x, ord);
  IF (SELECT count(DISTINCT (w.channel, w.destination)) <> count(*)
        FROM jsonb_to_recordset(want) AS w(channel text, destination text)) THEN
    RAISE EXCEPTION 'notification settings: the same destination twice'
      USING ERRCODE = 'check_violation';
  END IF;
  -- One write at a time per org, so that "before" is what this write replaces.
  PERFORM pg_advisory_xact_lock(hashtextextended('notification_settings:' || o::text, 0));
  IF EXISTS (
    SELECT 1 FROM jsonb_to_recordset(want) AS w(channel text, destination text)
    WHERE NOT CASE w.channel
      WHEN 'telegram' THEN EXISTS (SELECT 1 FROM public.chat_identities i
                                     WHERE i.org_id = o AND i.provider = 'telegram'
                                       AND i.state = 'live' AND i.destination = w.destination)
      WHEN 'email' THEN EXISTS (SELECT 1 FROM public.email_checks c
                                  WHERE c.org_id = o AND c.email = w.destination
                                    AND c.used_at IS NOT NULL)
      ELSE false END) THEN
    RETURN 'invalid_destination';
  END IF;
  before := public.notification_settings_snapshot(o);
  INSERT INTO public.notification_settings AS s
      (org_id, chat_enabled, chat_ceiling_micros, chat_ceiling_currency, updated_at)
    VALUES (o, p_chat_enabled, p_ceiling_micros, p_ceiling_currency, t)
    ON CONFLICT (org_id) DO UPDATE SET
      chat_enabled = EXCLUDED.chat_enabled,
      chat_ceiling_micros = EXCLUDED.chat_ceiling_micros,
      chat_ceiling_currency = EXCLUDED.chat_ceiling_currency,
      updated_at = EXCLUDED.updated_at;
  DELETE FROM public.notification_destinations d
    WHERE d.org_id = o
      AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(want) AS w(channel text, destination text)
                        WHERE w.channel = d.channel AND w.destination = d.destination);
  INSERT INTO public.notification_destinations AS d
      (id, org_id, channel, destination, events, enabled, created_at)
    SELECT gen_random_uuid(), o, w.channel, w.destination, w.events, w.enabled,
           t + w.ord * interval '1 microsecond'
      FROM jsonb_to_recordset(want)
        AS w(channel text, destination text, events text[], enabled boolean, ord integer)
      ORDER BY w.ord
    ON CONFLICT (org_id, channel, destination) DO UPDATE SET
      events = EXCLUDED.events, enabled = EXCLUDED.enabled;
  INSERT INTO public.notification_settings_events (id, org_id, actor_user_id, before, after)
    VALUES (gen_random_uuid(), o, p_actor_user, before, public.notification_settings_snapshot(o));
  RETURN 'ok';
END
$$;
--> statement-breakpoint
-- The week the queue sends now, from the database clock: its Monday (the start of the latest
-- closed week, UTC), and the window of its row. Outside the window: no row (week is NULL).
CREATE FUNCTION weekly_report_window(p_at timestamptz,
  OUT week date, OUT due_at timestamptz, OUT expires_at timestamptz)
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  -- In UTC wall-clock time, so the result never depends on the session's TimeZone: every step
  -- below is timestamp (without zone) arithmetic, converted to timestamptz once.
  m timestamp;
BEGIN
  IF p_at IS NULL THEN
    RETURN;
  END IF;
  m := date_trunc('week', p_at AT TIME ZONE 'UTC');
  IF p_at >= (m + interval '2 days 7 hours') AT TIME ZONE 'UTC' THEN
    RETURN;
  END IF;
  week := (m - interval '7 days')::date;
  due_at := (m + interval '7 hours') AT TIME ZONE 'UTC';
  expires_at := (m + interval '2 days 7 hours') AT TIME ZONE 'UTC';
END
$$;
--> statement-breakpoint
-- The deterministic source of an org's week: the SHA-256 of both, shaped as a UUID. The week is
-- hashed as its day number since 2000-01-01, never as date text, which follows the session's
-- DateStyle: the same org and week always give the same source (one e-mail, rule 5).
CREATE FUNCTION weekly_report_source(p_org uuid, p_week date) RETURNS uuid
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT substr(encode(sha256(convert_to(
           'weekly_report:' || p_org::text || ':' || (p_week - DATE '2000-01-01')::text, 'UTF8')),
           'hex'), 1, 32)::uuid
$$;
--> statement-breakpoint
CREATE FUNCTION weekly_report_orgs() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT DISTINCT d.org_id FROM public.notification_destinations d
   WHERE d.channel = 'email' AND d.enabled AND 'weekly_report' = ANY (d.events)
   ORDER BY d.org_id
$$;
--> statement-breakpoint
-- Internal: the queueing at a given time (the tests' way into the windows; no runtime grant).
-- Returns the number of rows queued: 0 outside the window, for an org with no such destination,
-- and for a week already queued.
CREATE FUNCTION queue_weekly_report_at(p_org uuid, t timestamptz) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  w record;
  n integer;
BEGIN
  IF p_org IS NULL OR t IS NULL THEN
    RAISE EXCEPTION 'queue_weekly_report: an org and a time' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO w FROM public.weekly_report_window(t);
  -- A locked org gets no row (the claim would close it account_locked anyway).
  IF w.week IS NULL OR public.org_locked(p_org) THEN
    RETURN 0;
  END IF;
  WITH made AS (
    INSERT INTO public.chat_deliveries
        (id, org_id, kind, channel, destination, source_id, prompt_id, status, attempt,
         created_at, expires_at, next_attempt_at)
      SELECT gen_random_uuid(), p_org, 'weekly_report', 'email', d.destination,
             public.weekly_report_source(p_org, w.week), NULL, 'pending', 0,
             t, w.expires_at, greatest(t, w.due_at)
        FROM public.notification_destinations d
       WHERE d.org_id = p_org AND d.channel = 'email' AND d.enabled
         AND 'weekly_report' = ANY (d.events)
       ORDER BY d.destination
      ON CONFLICT (kind, source_id, channel, destination) DO NOTHING
      RETURNING 1
  )
  SELECT count(*) INTO n FROM made;
  RETURN n;
END
$$;
--> statement-breakpoint
-- One org, one transaction (rule 3), at the database's clock.
CREATE FUNCTION queue_weekly_report(p_org uuid) RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT public.queue_weekly_report_at(p_org, clock_timestamp())
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION weekly_report_window(timestamptz), weekly_report_source(uuid, date),
  weekly_report_orgs(), queue_weekly_report_at(uuid, timestamptz), queue_weekly_report(uuid)
  FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION weekly_report_orgs(), queue_weekly_report(uuid) TO levyrail_worker;
