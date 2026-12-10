ALTER TABLE "oauth_flows" DROP CONSTRAINT "oauth_flows_purpose";--> statement-breakpoint
ALTER TABLE "oauth_flows" ADD CONSTRAINT "oauth_flows_purpose" CHECK (("oauth_flows"."purpose" = 'login' AND "oauth_flows"."provider" IN ('google', 'github') AND "oauth_flows"."org_id" IS NULL AND "oauth_flows"."user_id" IS NULL AND "oauth_flows"."session_id" IS NULL AND "oauth_flows"."host" IS NULL) OR ("oauth_flows"."purpose" = 'connect' AND "oauth_flows"."provider" IN ('notion', 'shopify', 'webflow', 'google') AND "oauth_flows"."org_id" IS NOT NULL AND "oauth_flows"."user_id" IS NOT NULL AND "oauth_flows"."session_id" IS NOT NULL AND CASE "oauth_flows"."provider" WHEN 'shopify' THEN "oauth_flows"."host" IS NOT NULL AND "oauth_flows"."host" ~ '^[a-z0-9][a-z0-9-]{0,59}\.myshopify\.com$' WHEN 'google' THEN "oauth_flows"."host" IS NOT NULL AND octet_length("oauth_flows"."host") <= 2048 AND "oauth_flows"."host" ~ '^(sc-domain:[a-z0-9.-]{1,253}|https://[^[:space:]]+/)$' ELSE "oauth_flows"."host" IS NULL END) OR ("oauth_flows"."purpose" = 'slack_install' AND "oauth_flows"."provider" = 'slack' AND "oauth_flows"."org_id" IS NOT NULL AND "oauth_flows"."user_id" IS NOT NULL AND "oauth_flows"."session_id" IS NOT NULL AND "oauth_flows"."host" IS NULL));--> statement-breakpoint
-- Hand-written from here (F2 §6, api-spec §4.15; issue #1123). The Slack install is an OAuth
-- flow of a signed-in person, like the connect flows of 0083: `start` stores the flow for the
-- session's org, the callback finds it by its state and completes it in one statement. The flow
-- row is its own purpose ('slack_install'), so no connect function can find or consume it and
-- it never stores a connector account.
-- `start`: 'begun', 'not_allowed' (the session is not a live one of this user and org, or the
-- org is locked) or 'org_has_installation' (refused before any redirect to Slack). Nothing is
-- written but the flow.
CREATE FUNCTION slack_begin_install(p_user uuid, p_session uuid, p_state_hash text, p_ttl interval)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  t timestamptz := clock_timestamp();
  v_ip text;
BEGIN
  IF (p_user IS NOT NULL AND p_session IS NOT NULL AND p_state_hash ~ '^[0-9a-f]{64}$'
      AND p_ttl > interval '0' AND p_ttl <= interval '10 minutes') IS NOT TRUE THEN
    RAISE EXCEPTION 'slack_begin_install: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF o IS NULL OR NOT public.oauth_connect_allowed(o, p_user, p_session) THEN
    RETURN 'not_allowed';
  END IF;
  IF EXISTS (SELECT 1 FROM public.slack_installations i WHERE i.org_id = o AND i.revoked_at IS NULL) THEN
    RETURN 'org_has_installation';
  END IF;
  SELECT s.ip_hmac INTO v_ip FROM public.sessions s WHERE s.id = p_session;
  INSERT INTO public.oauth_flows (id, purpose, provider, state_hash, ip_hmac, created_at, expires_at,
                                  org_id, user_id, session_id, host)
    VALUES (gen_random_uuid(), 'slack_install', 'slack', p_state_hash, v_ip, t, t + p_ttl,
            o, p_user, p_session, NULL);
  RETURN 'begun';
END
$$;
--> statement-breakpoint
-- The live, unconsumed install flow of this state: whose it is. Consumes nothing. The callback
-- has no session; the state, matched to the browser's cookie by the route, is the credential.
CREATE FUNCTION slack_find_install(p_state_hash text)
RETURNS TABLE(org_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT f.org_id FROM public.oauth_flows f
   WHERE f.state_hash = p_state_hash AND f.purpose = 'slack_install' AND f.provider = 'slack'
     AND f.consumed_at IS NULL AND f.expires_at > clock_timestamp()
$$;
--> statement-breakpoint
-- The callback's one statement. The flow is consumed first (a state works once, also under
-- concurrent callbacks) and stays consumed after every outcome but 'flow_invalid'. The tenant
-- is the flow's: p_org is what the route sealed the token for, and the session org is what
-- install_slack_workspace (0087) writes for; anything but the flow's own is an error that rolls
-- the statement back. The installer is the flow's user.
CREATE FUNCTION slack_complete_install(p_state_hash text, p_id uuid, p_org uuid, p_team_id text,
  p_key_id text, p_nonce bytea, p_ciphertext bytea)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  f public.oauth_flows%ROWTYPE;
BEGIN
  IF (p_state_hash ~ '^[0-9a-f]{64}$'
      AND num_nulls(p_id, p_org, p_team_id, p_key_id, p_nonce, p_ciphertext) = 0) IS NOT TRUE THEN
    RAISE EXCEPTION 'slack_complete_install: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  UPDATE public.oauth_flows x SET consumed_at = clock_timestamp()
    WHERE x.state_hash = p_state_hash AND x.purpose = 'slack_install' AND x.provider = 'slack'
      AND x.consumed_at IS NULL AND x.expires_at > clock_timestamp()
    RETURNING x.* INTO f;
  IF f.id IS NULL THEN
    RETURN 'flow_invalid';
  END IF;
  IF p_org <> f.org_id OR public.app_current_org_id() IS DISTINCT FROM f.org_id THEN
    RAISE EXCEPTION 'slack_complete_install: the installation is not for the org of the flow'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT public.oauth_connect_allowed(f.org_id, f.user_id, f.session_id) THEN
    RETURN 'not_allowed';
  END IF;
  RETURN public.install_slack_workspace(f.user_id, p_id, p_team_id, p_key_id, p_nonce, p_ciphertext);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION slack_begin_install(uuid, uuid, text, interval), slack_find_install(text),
  slack_complete_install(text, uuid, uuid, text, text, bytea, bytea) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION slack_begin_install(uuid, uuid, text, interval), slack_find_install(text),
  slack_complete_install(text, uuid, uuid, text, text, bytea, bytea) TO levyrail_app;
