CREATE TABLE "email_checks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"email" text NOT NULL,
	"token_hash" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	CONSTRAINT "email_checks_token_hash_key" UNIQUE("token_hash"),
	CONSTRAINT "email_checks_shape" CHECK ("email_checks"."token_hash" ~ '^[0-9a-f]{64}$' AND "email_checks"."email" = lower("email_checks"."email") AND "email_checks"."email" ~ '^[!-~]{3,254}$' AND position('@' in "email_checks"."email") > 1 AND "email_checks"."expires_at" > "email_checks"."created_at" AND "email_checks"."expires_at" <= "email_checks"."created_at" + interval '24 hours')
);
--> statement-breakpoint
CREATE TABLE "notification_destinations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"destination" text NOT NULL,
	"events" text[] NOT NULL,
	"enabled" boolean NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "notification_destinations_org_channel_destination_key" UNIQUE("org_id","channel","destination"),
	CONSTRAINT "notification_destinations_channel_known" CHECK ("notification_destinations"."channel" IN ('telegram', 'slack', 'email')),
	CONSTRAINT "notification_destinations_shape" CHECK ("notification_destinations"."destination" ~ '^[!-~]{1,254}$' AND cardinality("notification_destinations"."events") BETWEEN 1 AND 3 AND "notification_destinations"."events" <@ ARRAY['anomaly_alert', 'kill_switch_on', 'verification_mismatch']::text[])
);
--> statement-breakpoint
CREATE TABLE "notification_settings" (
	"org_id" uuid PRIMARY KEY NOT NULL,
	"chat_enabled" boolean DEFAULT false NOT NULL,
	"chat_ceiling_micros" bigint,
	"chat_ceiling_currency" text,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "notification_settings_ceiling" CHECK (("notification_settings"."chat_ceiling_micros" IS NULL AND "notification_settings"."chat_ceiling_currency" IS NULL) OR ("notification_settings"."chat_ceiling_micros" >= 0 AND "notification_settings"."chat_ceiling_currency" ~ '^[A-Z]{3}$'))
);
--> statement-breakpoint
CREATE TABLE "notification_settings_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"actor_user_id" uuid NOT NULL,
	"before" jsonb NOT NULL,
	"after" jsonb NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_settings_events_objects" CHECK (jsonb_typeof("notification_settings_events"."before") = 'object' AND jsonb_typeof("notification_settings_events"."after") = 'object')
);
--> statement-breakpoint
ALTER TABLE "email_checks" ADD CONSTRAINT "email_checks_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_checks" ADD CONSTRAINT "email_checks_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_destinations" ADD CONSTRAINT "notification_destinations_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_settings" ADD CONSTRAINT "notification_settings_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_settings_events" ADD CONSTRAINT "notification_settings_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_settings_events" ADD CONSTRAINT "notification_settings_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "email_checks_user_idx" ON "email_checks" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "email_checks_org_idx" ON "email_checks" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "notification_settings_events_org_idx" ON "notification_settings_events" USING btree ("org_id","recorded_at");
--> statement-breakpoint
-- Hand-written from here (f2 spec §5 and §6, api-spec §4.15).
-- * Tenants read notification_settings, notification_destinations and
--   notification_settings_events; nobody but the functions below touches email_checks. Every
--   write goes through a function, as a user of the org of the session.
-- * notification_settings_events is append-only and holds no chat id or address: a destination
--   is its id and the SHA-256 of its text, so the table is kept when an account is erased.
-- * erasure_apply (body of 0074) also deletes the orgs' destinations and e-mail checks.
REVOKE ALL ON notification_settings, notification_destinations, notification_settings_events, email_checks FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON notification_settings, notification_destinations, notification_settings_events TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "notification_settings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "notification_destinations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "notification_settings_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "email_checks" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY notification_settings_read ON "notification_settings" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE POLICY notification_destinations_read ON "notification_destinations" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE POLICY notification_settings_events_read ON "notification_settings_events" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER email_checks_same_org BEFORE INSERT ON "email_checks"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('user_id:users');
--> statement-breakpoint
CREATE TRIGGER notification_settings_events_append_only BEFORE UPDATE OR DELETE ON "notification_settings_events"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER notification_settings_events_no_truncate BEFORE TRUNCATE ON "notification_settings_events"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- Strict: a user of exactly org_id (not of its agency), and the database clock.
CREATE FUNCTION stamp_notification_settings_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (SELECT u.org_id FROM public.users u WHERE u.id = NEW.actor_user_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM public.reject_cross_org('actor_user_id');
  END IF;
  NEW.recorded_at := clock_timestamp();
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER notification_settings_events_stamp BEFORE INSERT ON "notification_settings_events"
  FOR EACH ROW EXECUTE FUNCTION stamp_notification_settings_event();
--> statement-breakpoint
-- Internal: the settings of one org as the event records them. Money is a string of an integer
-- (hard rule 1); a destination is named by id and hash only.
CREATE FUNCTION notification_settings_snapshot(p_org uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT jsonb_build_object(
    'chat_enabled', coalesce((SELECT s.chat_enabled FROM public.notification_settings s WHERE s.org_id = p_org), false),
    'chat_ceiling', (SELECT jsonb_build_object('amount_micros', s.chat_ceiling_micros::text,
                                               'currency', s.chat_ceiling_currency)
                       FROM public.notification_settings s
                       WHERE s.org_id = p_org AND s.chat_ceiling_micros IS NOT NULL),
    'destinations', coalesce((SELECT jsonb_agg(jsonb_build_object(
                                  'id', d.id, 'channel', d.channel,
                                  'destination_sha256', encode(sha256(convert_to(d.destination, 'UTF8')), 'hex'),
                                  'events', to_jsonb(d.events), 'enabled', d.enabled)
                                ORDER BY d.created_at, d.id)
                              FROM public.notification_destinations d WHERE d.org_id = p_org), '[]'::jsonb))
$$;
--> statement-breakpoint
-- PUT of the whole settings (api-spec §4.15). p_destinations is a JSON array of
-- { channel, destination, events, enabled }. One word comes back:
--   invalid_destination  a destination the org may not use: a telegram chat that is not the chat
--                        of a live identity of the org, an address the org has not verified,
--                        any slack channel (until installations exist). Nothing is written.
--   ok                   the settings are replaced (a destination keeps its id while its channel
--                        and text stay) and one event row records before and after.
-- A malformed request is a check_violation: the route validates first.
CREATE FUNCTION set_notification_settings(p_actor_user uuid, p_chat_enabled boolean,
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
      AND jsonb_array_length(e -> 'events') BETWEEN 1 AND 3
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(e -> 'events') v
                        WHERE jsonb_typeof(v) <> 'string'
                           OR v #>> '{}' NOT IN ('anomaly_alert', 'kill_switch_on', 'verification_mismatch'))
      AND (SELECT count(DISTINCT v) FROM jsonb_array_elements_text(e -> 'events') v)
            = jsonb_array_length(e -> 'events');
    IF NOT ok THEN
      RAISE EXCEPTION 'notification settings: a destination has a channel, a destination, one to three different known events and enabled'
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
-- api-spec §4.15: an address to verify. The rows are the counters, in a sliding window, checked
-- in this order: 5 per user per hour and 20 per org per day ('rate_limited', with the seconds
-- until one more is allowed), then three open checks of the user ('too_many_open'). Otherwise
-- 'started' with the expiry. The lifetime is the caller's, 1 second to 24 hours.
CREATE FUNCTION start_email_check(p_user uuid, p_email text, p_token_hash text, p_ttl interval,
  OUT outcome text, OUT expires_at timestamptz, OUT retry_after_seconds integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  t timestamptz := clock_timestamp();
  free_user timestamptz;
  free_org timestamptz;
BEGIN
  IF o IS NULL OR p_user IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_user AND u.org_id = o) THEN
    RAISE EXCEPTION 'start_email_check: not a user of this org' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_ttl IS NULL OR p_ttl < interval '1 second' OR p_ttl > interval '24 hours' THEN
    RAISE EXCEPTION 'start_email_check: the lifetime is 1 second to 24 hours' USING ERRCODE = 'check_violation';
  END IF;
  -- One at a time per org, so that the counts below are the counts the insert sees.
  PERFORM pg_advisory_xact_lock(hashtextextended('email_check:' || o::text, 0));
  -- The fifth newest row of the user within the hour, the twentieth of the org within the day:
  -- when it leaves its window, one more is allowed.
  SELECT c.created_at + interval '1 hour' INTO free_user FROM public.email_checks c
    WHERE c.user_id = p_user AND c.created_at > t - interval '1 hour'
    ORDER BY c.created_at DESC OFFSET 4 LIMIT 1;
  SELECT c.created_at + interval '24 hours' INTO free_org FROM public.email_checks c
    WHERE c.org_id = o AND c.created_at > t - interval '24 hours'
    ORDER BY c.created_at DESC OFFSET 19 LIMIT 1;
  IF free_user IS NOT NULL OR free_org IS NOT NULL THEN
    outcome := 'rate_limited';
    retry_after_seconds := greatest(1, ceil(extract(epoch FROM
      greatest(coalesce(free_user, free_org), coalesce(free_org, free_user)) - t))::integer);
    RETURN;
  END IF;
  IF (SELECT count(*) FROM public.email_checks c
        WHERE c.user_id = p_user AND c.used_at IS NULL AND c.expires_at > t) >= 3 THEN
    outcome := 'too_many_open';
    RETURN;
  END IF;
  INSERT INTO public.email_checks (id, org_id, user_id, email, token_hash, created_at, expires_at)
    VALUES (gen_random_uuid(), o, p_user, lower(p_email), p_token_hash, t, t + p_ttl);
  outcome := 'started';
  expires_at := t + p_ttl;
END
$$;
--> statement-breakpoint
-- The button of the confirmation page, in a session of the org. An unknown, expired, used or
-- other org's token is one answer; a token works once (the row lock of the UPDATE decides).
CREATE FUNCTION confirm_email_check(p_token_hash text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  t timestamptz := clock_timestamp();
BEGIN
  IF o IS NULL THEN
    RAISE EXCEPTION 'confirm_email_check: no organization in this session' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.email_checks c SET used_at = t
    WHERE c.token_hash = p_token_hash AND c.org_id = o AND c.used_at IS NULL AND c.expires_at > t;
  IF FOUND THEN
    RETURN 'verified';
  END IF;
  RETURN 'not_found';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION stamp_notification_settings_event(), notification_settings_snapshot(uuid),
  set_notification_settings(uuid, boolean, bigint, text, jsonb),
  start_email_check(uuid, text, text, interval), confirm_email_check(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION set_notification_settings(uuid, boolean, bigint, text, jsonb),
  start_email_check(uuid, text, text, interval), confirm_email_check(text) TO levyrail_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION erasure_apply(p_person uuid, p_orgs uuid[], p_by text, p_reason text, p_counts jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  at timestamptz := clock_timestamp();
  was_org text := current_setting('app.org_id', true);
  mail text;
  req uuid := gen_random_uuid();
  o uuid;
  k uuid;
  r record;
  n bigint;
  c jsonb := '{}'::jsonb;
  keys bigint := 0;
  shredded bigint := 0;
BEGIN
  SELECT p.email INTO STRICT mail FROM public.people p WHERE p.id = p_person;

  -- Credentials and sign-in material.
  FOREACH o IN ARRAY p_orgs LOOP
    PERFORM set_config('app.org_id', o::text, true);
    FOR k IN SELECT a.id FROM public.api_keys a WHERE a.org_id = o AND a.revoked_at IS NULL ORDER BY a.id LOOP
      IF public.revoke_api_key(k, at) <> 'revoked' THEN
        RAISE EXCEPTION 'erase_account: key % was not revoked', k USING ERRCODE = 'internal_error';
      END IF;
      keys := keys + 1;
    END LOOP;
  END LOOP;
  c := c || jsonb_build_object('api_keys_revoked', keys);
  -- 0072 (ADR-011 §2.9): the orgs' OAuth flows, the
  -- person's provider identities, and with the tokens of the address also the one-time tokens
  -- that carry one of those identities (their address can be another one, §2.3 rule 1).
  DELETE FROM public.oauth_flows f WHERE f.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('oauth_flows_deleted', n);
  DELETE FROM public.sessions s WHERE s.org_id = ANY (p_orgs) OR s.person_id = p_person;
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('sessions_deleted', n);
  DELETE FROM public.magic_link_tokens m
    WHERE m.email = mail
       OR (m.identity_provider, m.identity_subject) IN
          (SELECT i.provider, i.subject FROM public.user_identities i WHERE i.person_id = p_person);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('magic_links_deleted', n);
  DELETE FROM public.user_identities i WHERE i.person_id = p_person;
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('user_identities_deleted', n);
  -- 0074 (f2 §2): the orgs' linked chat accounts (handle and chat id are personal data) and
  -- their open link codes.
  DELETE FROM public.chat_link_codes l WHERE l.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('chat_link_codes_deleted', n);
  DELETE FROM public.chat_identities i WHERE i.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('chat_identities_deleted', n);
  -- 0075 (f2 §5): where the orgs' alerts went and the addresses they verified.
  DELETE FROM public.notification_destinations d WHERE d.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('notification_destinations_deleted', n);
  DELETE FROM public.email_checks e WHERE e.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('email_checks_deleted', n);

  -- Mutable content that needs no marker: stored responses go, a wallet is closed (its key
  -- stays, ADR-010 §2.9).
  DELETE FROM public.idempotency_keys i WHERE i.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('idempotency_keys_deleted', n);
  DELETE FROM public.connector_secrets s WHERE s.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('connector_secrets_deleted', n);
  UPDATE public.wallet_limits w
    SET max_per_payment = 0, max_per_day = 0, max_per_month = 0, allowed_recipients = '{}'::text[],
        updated_at = at
    WHERE w.org_id = ANY (p_orgs)
      AND (w.max_per_payment, w.max_per_day, w.max_per_month, w.allowed_recipients)
          IS DISTINCT FROM (0::numeric, 0::numeric, 0::numeric, '{}'::text[]);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('wallet_limits_closed', n);

  -- The record and the markers, then the content of the ledgers.
  INSERT INTO public.erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
    VALUES (req, p_person, p_orgs, encode(sha256(convert_to(mail, 'UTF8')), 'hex'), p_by, p_reason, p_counts);
  INSERT INTO public.org_content_erasures (org_id, erased_at, erasure_request_id)
    SELECT x, at, req FROM unnest(p_orgs) AS x ORDER BY x;
  FOR r IN SELECT t.tbl, sum(t.rows)::bigint AS rows
             FROM unnest(p_orgs) AS x, LATERAL public.erasure_redact(x) AS t GROUP BY t.tbl ORDER BY t.tbl LOOP
    c := c || jsonb_build_object('content:' || r.tbl, r.rows);
  END LOOP;

  PERFORM set_config('levyrail.erasure', 'on', true);
  UPDATE public.webhook_endpoints w SET url = 'https://erased.invalid/' || w.id::text, active = false
    WHERE w.org_id = ANY (p_orgs)
      AND (w.active OR w.url <> 'https://erased.invalid/' || w.id::text);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('webhook_endpoints_closed', n);
  UPDATE public.connector_accounts a
    SET label = 'erased',
        host = CASE WHEN a.host IS NULL THEN NULL ELSE 'erased-' || a.id::text || '.myshopify.com' END,
        revoked_at = coalesce(a.revoked_at, at),
        revoked_by_user_id = coalesce(a.revoked_by_user_id, a.created_by_user_id)
    WHERE a.org_id = ANY (p_orgs)
      AND (a.revoked_at IS NULL OR a.label <> 'erased'
           OR a.host IS DISTINCT FROM (CASE WHEN a.host IS NULL THEN NULL
                                            ELSE 'erased-' || a.id::text || '.myshopify.com' END));
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('connector_accounts_closed', n);
  PERFORM set_config('levyrail.erasure', 'off', true);

  -- The vault: every subject key of the orgs is destroyed (a legal hold was refused before).
  FOREACH o IN ARRAY p_orgs LOOP
    PERFORM set_config('app.org_id', o::text, true);
    FOR k IN SELECT s.id FROM public.pii_subject_keys s
              WHERE s.org_id = o AND s.wrapped_dek IS NOT NULL ORDER BY s.id LOOP
      IF public.shred_pii_subject(k, p_by, p_reason, at) <> 'shredded' THEN
        RAISE EXCEPTION 'erase_account: subject key % was not shredded', k USING ERRCODE = 'internal_error';
      END IF;
      shredded := shredded + 1;
    END LOOP;
  END LOOP;
  PERFORM set_config('app.org_id', coalesce(was_org, ''), true);
  c := c || jsonb_build_object('pii_subjects_shredded', shredded);

  -- Identity.
  UPDATE public.people p SET email = 'erased+' || p.id::text || '@erased.invalid', deleted_at = at
    WHERE p.id = p_person;
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('people', n);
  UPDATE public.organizations g SET name = 'Erased account' WHERE g.id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('organizations', n);
  RETURN c;
END
$$;

