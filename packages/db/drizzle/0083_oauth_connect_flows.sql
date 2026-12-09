ALTER TABLE "oauth_flows" DROP CONSTRAINT "oauth_flows_purpose";--> statement-breakpoint
ALTER TABLE "oauth_flows" ADD CONSTRAINT "oauth_flows_purpose" CHECK (("oauth_flows"."purpose" = 'login' AND "oauth_flows"."provider" IN ('google', 'github') AND "oauth_flows"."org_id" IS NULL AND "oauth_flows"."user_id" IS NULL AND "oauth_flows"."session_id" IS NULL AND "oauth_flows"."host" IS NULL) OR ("oauth_flows"."purpose" = 'connect' AND "oauth_flows"."provider" IN ('notion', 'shopify', 'webflow') AND "oauth_flows"."org_id" IS NOT NULL AND "oauth_flows"."user_id" IS NOT NULL AND "oauth_flows"."session_id" IS NOT NULL AND CASE "oauth_flows"."provider" WHEN 'shopify' THEN "oauth_flows"."host" IS NOT NULL AND "oauth_flows"."host" ~ '^[a-z0-9][a-z0-9-]{0,59}\.myshopify\.com$' ELSE "oauth_flows"."host" IS NULL END));--> statement-breakpoint
-- The connect buttons (ADR-011 §2.4 and §2.5; issue #953 item 2). Webflow joins Notion and
-- Shopify (host null). The three functions below are the only way to a connect flow; the tenant
-- role still has no privilege on oauth_flows.
--
-- A session that may connect: this live session (database clock) of exactly this user and this
-- org, the person not deleted, the user still a user of the org, the org not locked.
CREATE FUNCTION oauth_connect_allowed(p_org uuid, p_user uuid, p_session uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (
           SELECT 1 FROM public.sessions s
             JOIN public.users u ON u.id = s.user_id AND u.org_id = s.org_id
            WHERE s.id = p_session AND s.org_id = p_org AND s.user_id = p_user
              AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
              AND NOT EXISTS (SELECT 1 FROM public.people p
                               WHERE p.id = s.person_id AND p.deleted_at IS NOT NULL))
         AND NOT public.org_locked(p_org)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION oauth_connect_allowed(uuid, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
-- `start`: stores the flow for the session's org (app.org_id; never an argument). The flow's
-- ip_hmac is the session's. Answers 'begun' or 'not_allowed' (nothing written).
CREATE FUNCTION oauth_begin_connect(p_user uuid, p_session uuid, p_provider text,
  p_state_hash text, p_host text, p_ttl interval)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  t timestamptz := clock_timestamp();
  v_ip text;
BEGIN
  IF (p_user IS NOT NULL AND p_session IS NOT NULL
      AND p_provider IN ('notion', 'shopify', 'webflow') AND p_state_hash ~ '^[0-9a-f]{64}$'
      AND CASE p_provider WHEN 'shopify'
            THEN p_host IS NOT NULL AND p_host ~ '^[a-z0-9][a-z0-9-]{0,59}\.myshopify\.com$'
            ELSE p_host IS NULL END
      AND p_ttl > interval '0' AND p_ttl <= interval '10 minutes') IS NOT TRUE THEN
    RAISE EXCEPTION 'oauth_begin_connect: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF o IS NULL OR NOT public.oauth_connect_allowed(o, p_user, p_session) THEN
    RETURN 'not_allowed';
  END IF;
  SELECT s.ip_hmac INTO v_ip FROM public.sessions s WHERE s.id = p_session;
  INSERT INTO public.oauth_flows (id, purpose, provider, state_hash, ip_hmac, created_at, expires_at,
                                  org_id, user_id, session_id, host)
    VALUES (gen_random_uuid(), 'connect', p_provider, p_state_hash, v_ip, t, t + p_ttl,
            o, p_user, p_session, p_host);
  RETURN 'begun';
END
$$;
--> statement-breakpoint
-- `callback`, before the provider is called: the org and host of a live, unconsumed connect flow.
-- It consumes nothing. No session and no org context: the state hash is the credential (32 random
-- bytes, hashed), and the route has already matched it to the browser's cookie.
CREATE FUNCTION oauth_find_connect(p_state_hash text, p_provider text)
RETURNS TABLE(org_id uuid, host text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT f.org_id, f.host FROM public.oauth_flows f
   WHERE f.state_hash = p_state_hash AND f.purpose = 'connect' AND f.provider = p_provider
     AND f.consumed_at IS NULL AND f.expires_at > clock_timestamp()
$$;
--> statement-breakpoint
-- `callback`, the one statement that stores the account. The flow is consumed first (a state
-- works once, also under concurrent callbacks) and stays consumed after every outcome but
-- 'flow_invalid'. The tenant is the flow's; p_org and p_host are what the route sealed the
-- secret for, and anything but the flow's own is an error that rolls the statement back.
CREATE FUNCTION oauth_complete_connect(p_state_hash text, p_provider text, p_id uuid, p_org uuid,
  p_label text, p_host text, p_key_id text, p_nonce bytea, p_ciphertext bytea)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  f public.oauth_flows%ROWTYPE;
  v_created timestamptz;
BEGIN
  IF (p_state_hash ~ '^[0-9a-f]{64}$' AND p_provider IN ('notion', 'shopify', 'webflow')
      AND num_nulls(p_id, p_org, p_label, p_key_id, p_nonce, p_ciphertext) = 0) IS NOT TRUE THEN
    RAISE EXCEPTION 'oauth_complete_connect: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  UPDATE public.oauth_flows x SET consumed_at = clock_timestamp()
    WHERE x.state_hash = p_state_hash AND x.purpose = 'connect' AND x.provider = p_provider
      AND x.consumed_at IS NULL AND x.expires_at > clock_timestamp()
    RETURNING x.* INTO f;
  IF f.id IS NULL THEN
    RETURN 'flow_invalid';
  END IF;
  IF p_org <> f.org_id OR p_host IS DISTINCT FROM f.host THEN
    RAISE EXCEPTION 'oauth_complete_connect: the account is not for the org and host of the flow'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT public.oauth_connect_allowed(f.org_id, f.user_id, f.session_id) THEN
    RETURN 'not_allowed';
  END IF;
  IF EXISTS (SELECT 1 FROM public.connector_accounts a
              WHERE a.org_id = f.org_id AND a.provider = p_provider AND a.revoked_at IS NULL) THEN
    RETURN 'connector_exists';
  END IF;
  BEGIN
    INSERT INTO public.connector_accounts AS a (id, org_id, provider, label, host, credential_ref, created_by_user_id)
      VALUES (p_id, f.org_id, p_provider, p_label, f.host, 'connector/' || p_id::text, f.user_id)
      RETURNING a.created_at INTO v_created;
    INSERT INTO public.connector_secrets (account_id, org_id, key_id, nonce, ciphertext, created_at)
      VALUES (p_id, f.org_id, p_key_id, p_nonce, p_ciphertext, v_created);
  EXCEPTION WHEN unique_violation THEN
    -- A concurrent connect of the same provider won (connector_accounts_live_unique), or the id
    -- is taken: either way nothing of this account is stored.
    RETURN 'connector_exists';
  END;
  RETURN 'connected';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION oauth_begin_connect(uuid, uuid, text, text, text, interval),
  oauth_find_connect(text, text),
  oauth_complete_connect(text, text, uuid, uuid, text, text, text, bytea, bytea) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION oauth_begin_connect(uuid, uuid, text, text, text, interval),
  oauth_find_connect(text, text),
  oauth_complete_connect(text, text, uuid, uuid, text, text, text, bytea, bytea) TO levyrail_app;
