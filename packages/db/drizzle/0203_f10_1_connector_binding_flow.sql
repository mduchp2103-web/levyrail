ALTER TABLE "oauth_flows" DROP CONSTRAINT "oauth_flows_purpose";--> statement-breakpoint
ALTER TABLE "oauth_flows" ADD CONSTRAINT "oauth_flows_purpose" CHECK (("oauth_flows"."purpose" = 'login' AND "oauth_flows"."provider" IN ('google', 'github') AND "oauth_flows"."org_id" IS NULL AND "oauth_flows"."user_id" IS NULL AND "oauth_flows"."session_id" IS NULL AND "oauth_flows"."host" IS NULL) OR ("oauth_flows"."purpose" = 'connect' AND "oauth_flows"."provider" IN ('notion', 'shopify', 'webflow', 'google', 'discord', 'teams') AND "oauth_flows"."org_id" IS NOT NULL AND "oauth_flows"."user_id" IS NOT NULL AND "oauth_flows"."session_id" IS NOT NULL AND CASE "oauth_flows"."provider" WHEN 'shopify' THEN "oauth_flows"."host" IS NOT NULL AND "oauth_flows"."host" ~ '^[a-z0-9][a-z0-9-]{0,59}\.myshopify\.com$' WHEN 'google' THEN "oauth_flows"."host" IS NOT NULL AND octet_length("oauth_flows"."host") <= 2048 AND "oauth_flows"."host" ~ '^(sc-domain:[a-z0-9.-]{1,253}|https://[^[:space:]]+/)$' ELSE "oauth_flows"."host" IS NULL END) OR ("oauth_flows"."purpose" = 'slack_install' AND "oauth_flows"."provider" = 'slack' AND "oauth_flows"."org_id" IS NOT NULL AND "oauth_flows"."user_id" IS NOT NULL AND "oauth_flows"."session_id" IS NOT NULL AND "oauth_flows"."host" IS NULL) OR ("oauth_flows"."purpose" = 'woocommerce_connect' AND "oauth_flows"."provider" = 'woocommerce' AND "oauth_flows"."org_id" IS NOT NULL AND "oauth_flows"."user_id" IS NOT NULL AND "oauth_flows"."session_id" IS NOT NULL AND "oauth_flows"."host" IS NOT NULL AND octet_length("oauth_flows"."host") <= 200 AND "oauth_flows"."host" ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$' AND "oauth_flows"."host" !~ '\.(0x[0-9a-f]*|[0-9]+)$'));--> statement-breakpoint
-- F10-1 (high): a binding moved another org's Discord guild or Teams team on one bare call. Discord
-- and Teams now begin a connect flow as the other providers do, and the binding consumes it.
CREATE OR REPLACE FUNCTION oauth_begin_connect(p_user uuid, p_session uuid, p_provider text,
  p_state_hash text, p_host text, p_ttl interval)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  t timestamptz := clock_timestamp();
  v_ip text;
BEGIN
  IF (p_user IS NOT NULL AND p_session IS NOT NULL
      AND p_provider IN ('notion', 'shopify', 'webflow', 'google', 'discord', 'teams') AND p_state_hash ~ '^[0-9a-f]{64}$'
      AND CASE p_provider WHEN 'shopify'
            THEN p_host IS NOT NULL AND p_host ~ '^[a-z0-9][a-z0-9-]{0,59}\.myshopify\.com$'
            WHEN 'google'
            THEN p_host IS NOT NULL AND octet_length(p_host) <= 2048
                 AND p_host ~ '^(sc-domain:[a-z0-9.-]{1,253}|https://[^[:space:]]+/)$'
            ELSE p_host IS NULL END
      AND p_ttl > interval '0' AND p_ttl <= interval '10 minutes') IS NOT TRUE THEN
    RAISE EXCEPTION 'oauth_begin_connect: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF o IS NULL OR NOT public.oauth_connect_allowed(o, p_user, p_session) THEN
    RETURN 'not_allowed';
  END IF;
  -- ADR-011b §2.1: refused before any redirect to Google. The storing statement counts again,
  -- under the org's lock.
  IF p_provider = 'google'
     AND (SELECT count(*) FROM public.connector_accounts a
           WHERE a.org_id = o AND a.provider = 'search_console' AND a.revoked_at IS NULL) >= 50 THEN
    RETURN 'connector_limit';
  END IF;
  SELECT s.ip_hmac INTO v_ip FROM public.sessions s WHERE s.id = p_session;
  INSERT INTO public.oauth_flows (id, purpose, provider, state_hash, ip_hmac, created_at, expires_at,
                                  org_id, user_id, session_id, host)
    VALUES (gen_random_uuid(), 'connect', p_provider, p_state_hash, v_ip, t, t + p_ttl,
            o, p_user, p_session, p_host);
  RETURN 'begun';
END
$$;--> statement-breakpoint
DROP FUNCTION connect_connector_binding(uuid, uuid, text, text, text, text[]);--> statement-breakpoint
CREATE FUNCTION connect_connector_binding(p_state_hash text, p_id uuid, p_actor_user uuid, p_provider text,
  p_label text, p_host text, p_object_ids text[])
RETURNS public.connector_accounts
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  r public.connector_accounts%ROWTYPE;
  c text;
  t text;
  old uuid;
  olds uuid[];
  flow uuid;
BEGIN
  IF o IS NULL OR NOT EXISTS (SELECT 1 FROM public.organizations g WHERE g.id = o) THEN
    RAISE EXCEPTION 'connector binding: no organization in this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_actor_user IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_actor_user AND u.org_id = o) THEN
    RAISE EXCEPTION 'connector binding: the actor is not a user of the organization of this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- F10-1 (ADR-029 §2.3, ADR-030 §2): the binding completes a connect flow this org's user began
  -- from a live session, for this provider. The flow is single use; with none, nothing moves.
  IF p_state_hash IS NULL OR p_state_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'connector binding: no connect flow for this binding'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.oauth_flows x SET consumed_at = clock_timestamp()
    WHERE x.state_hash = p_state_hash AND x.purpose = 'connect' AND x.provider = p_provider
      AND x.org_id = o AND x.user_id = p_actor_user
      AND x.consumed_at IS NULL AND x.expires_at > clock_timestamp()
    RETURNING x.id INTO flow;
  IF flow IS NULL OR NOT EXISTS (
       SELECT 1 FROM public.oauth_flows x
        WHERE x.id = flow AND public.oauth_connect_allowed(x.org_id, x.user_id, x.session_id)) THEN
    RAISE EXCEPTION 'connector binding: no connect flow for this binding'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF num_nulls(p_id, p_provider, p_label, p_host) > 0 THEN
    RAISE EXCEPTION 'connector binding: id, provider, label and host are required'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_provider = 'discord' AND p_object_ids IS NOT NULL THEN
    RAISE EXCEPTION 'connector binding: a discord binding names no objects'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_provider = 'teams' AND NOT public.connector_ids_ok(p_object_ids,
       '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', 50) THEN
    RAISE EXCEPTION 'connector binding: a teams binding names 1 to 50 distinct teams, each a lower-case GUID'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_provider NOT IN ('discord', 'teams') THEN
    RAISE EXCEPTION 'connector binding: only discord and teams are bound'
      USING ERRCODE = 'check_violation';
  END IF;
  -- A fresh snapshot after each lock: another org's rows are read as committed.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'connector binding: a binding is made only in a READ COMMITTED transaction'
      USING ERRCODE = 'invalid_transaction_state';
  END IF;
  IF p_provider = 'teams' THEN
    -- One lock per team, in a fixed order: two crossing moves never deadlock.
    FOR t IN SELECT x FROM unnest(p_object_ids) AS x ORDER BY x LOOP
      PERFORM pg_advisory_xact_lock(hashtextextended('connector_team:' || p_host || ':' || t, 0));
    END LOOP;
  ELSE
    PERFORM pg_advisory_xact_lock(hashtextextended('connector_guild:' || p_host, 0));
  END IF;
  -- The org's own live account, read after the locks: a second bind of the same guild or tenant
  -- by this org that waited on the first sees its commit (C4 nit on #1597).
  IF EXISTS (SELECT 1 FROM public.connector_accounts a
              WHERE a.org_id = o AND a.provider = p_provider AND a.host = p_host
                AND a.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'connector binding: this guild or tenant is already connected'
      USING ERRCODE = 'unique_violation';
  END IF;
  BEGIN
    IF p_provider = 'discord' THEN
      -- The move (D-d4): the guild's live account under another org is revoked `moved`, with one
      -- `connector.moved` event for that org, before this org's account is inserted.
      PERFORM set_config('levyrail.connector_move', 'on', true);
      FOR old IN UPDATE public.connector_accounts a SET revoked_at = clock_timestamp(), revoked_reason = 'moved'
                  WHERE a.provider = 'discord' AND a.host = p_host AND a.revoked_at IS NULL AND a.org_id <> o
                 RETURNING a.id LOOP
        INSERT INTO public.connector_account_events (id, org_id, account_id, kind, reason, occurred_at)
          SELECT gen_random_uuid(), a.org_id, a.id, 'connector.moved', 'owner_connect', clock_timestamp()
            FROM public.connector_accounts a WHERE a.id = old;
      END LOOP;
      PERFORM set_config('levyrail.connector_move', 'off', true);
    END IF;
    INSERT INTO public.connector_accounts AS a (id, org_id, provider, label, host, credential_ref,
        created_by_user_id)
      VALUES (p_id, o, p_provider, p_label, p_host, 'connector/' || p_id::text, p_actor_user)
      RETURNING a.* INTO r;
    IF p_provider = 'teams' THEN
      PERFORM set_config('levyrail.connector_move', 'on', true);
      WITH moved AS (
        UPDATE public.connector_account_objects x SET released_at = clock_timestamp(), released_reason = 'moved'
         WHERE x.provider = 'teams' AND x.host = p_host AND x.object_id = ANY (p_object_ids)
           AND x.released_at IS NULL AND x.org_id <> o
        RETURNING x.account_id)
      SELECT array_agg(DISTINCT m.account_id ORDER BY m.account_id) INTO olds FROM moved m;
      FOREACH old IN ARRAY coalesce(olds, '{}'::uuid[]) LOOP
        INSERT INTO public.connector_account_events (id, org_id, account_id, kind, reason, occurred_at)
          SELECT gen_random_uuid(), a.org_id, a.id, 'connector.moved', 'owner_connect', clock_timestamp()
            FROM public.connector_accounts a WHERE a.id = old;
        IF NOT EXISTS (SELECT 1 FROM public.connector_account_objects y
                        WHERE y.account_id = old AND y.released_at IS NULL) THEN
          UPDATE public.connector_accounts a SET revoked_at = clock_timestamp(), revoked_reason = 'moved'
            WHERE a.id = old;
        END IF;
      END LOOP;
      PERFORM set_config('levyrail.connector_move', 'off', true);
      INSERT INTO public.connector_account_objects (account_id, org_id, provider, host, object_id)
        SELECT r.id, o, r.provider, r.host, x FROM unnest(p_object_ids) AS x;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS c = CONSTRAINT_NAME;
    IF c IN ('connector_accounts_discord_guild_unique', 'connector_account_objects_live_unique') THEN
      RETURN NULL;
    END IF;
    RAISE;
  END;
  RETURN r;
END
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION connect_connector_binding(text, uuid, uuid, text, text, text, text[]) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION connect_connector_binding(text, uuid, uuid, text, text, text, text[]) TO levyrail_app;
