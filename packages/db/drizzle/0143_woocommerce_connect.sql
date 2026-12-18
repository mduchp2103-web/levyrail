CREATE TABLE "connector_pending_secrets" (
	"flow_id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"key_id" text NOT NULL,
	"nonce" "bytea" NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connector_pending_secrets_key_id" CHECK ("connector_pending_secrets"."key_id" ~ '^[a-z0-9_-]{1,32}$'),
	CONSTRAINT "connector_pending_secrets_sizes" CHECK (octet_length("connector_pending_secrets"."nonce") = 12 AND octet_length("connector_pending_secrets"."ciphertext") BETWEEN 17 AND 4112)
);
--> statement-breakpoint
ALTER TABLE "oauth_flows" DROP CONSTRAINT "oauth_flows_purpose";--> statement-breakpoint
ALTER TABLE "connector_pending_secrets" ADD CONSTRAINT "connector_pending_secrets_flow_id_oauth_flows_id_fk" FOREIGN KEY ("flow_id") REFERENCES "public"."oauth_flows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_pending_secrets" ADD CONSTRAINT "connector_pending_secrets_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "connector_pending_secrets_created_idx" ON "connector_pending_secrets" USING btree ("created_at");--> statement-breakpoint
ALTER TABLE "oauth_flows" ADD CONSTRAINT "oauth_flows_purpose" CHECK (("oauth_flows"."purpose" = 'login' AND "oauth_flows"."provider" IN ('google', 'github') AND "oauth_flows"."org_id" IS NULL AND "oauth_flows"."user_id" IS NULL AND "oauth_flows"."session_id" IS NULL AND "oauth_flows"."host" IS NULL) OR ("oauth_flows"."purpose" = 'connect' AND "oauth_flows"."provider" IN ('notion', 'shopify', 'webflow', 'google') AND "oauth_flows"."org_id" IS NOT NULL AND "oauth_flows"."user_id" IS NOT NULL AND "oauth_flows"."session_id" IS NOT NULL AND CASE "oauth_flows"."provider" WHEN 'shopify' THEN "oauth_flows"."host" IS NOT NULL AND "oauth_flows"."host" ~ '^[a-z0-9][a-z0-9-]{0,59}\.myshopify\.com$' WHEN 'google' THEN "oauth_flows"."host" IS NOT NULL AND octet_length("oauth_flows"."host") <= 2048 AND "oauth_flows"."host" ~ '^(sc-domain:[a-z0-9.-]{1,253}|https://[^[:space:]]+/)$' ELSE "oauth_flows"."host" IS NULL END) OR ("oauth_flows"."purpose" = 'slack_install' AND "oauth_flows"."provider" = 'slack' AND "oauth_flows"."org_id" IS NOT NULL AND "oauth_flows"."user_id" IS NOT NULL AND "oauth_flows"."session_id" IS NOT NULL AND "oauth_flows"."host" IS NULL) OR ("oauth_flows"."purpose" = 'woocommerce_connect' AND "oauth_flows"."provider" = 'woocommerce' AND "oauth_flows"."org_id" IS NOT NULL AND "oauth_flows"."user_id" IS NOT NULL AND "oauth_flows"."session_id" IS NOT NULL AND "oauth_flows"."host" IS NOT NULL AND octet_length("oauth_flows"."host") <= 200 AND "oauth_flows"."host" ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$' AND "oauth_flows"."host" !~ '\.(0x[0-9a-f]*|[0-9]+)$'));--> statement-breakpoint
-- Hand-written from here (issue #1669 part B; ADR-011c §2 item 1; docs/connectors/woocommerce.md §5).
-- A WooCommerce store hands its key to Levyrail in two steps, bound to the person's browser as the
-- connect flows of 0083 are:
-- * `start` stores a 'woocommerce_connect' flow for the session's org and the store's host
--   (woocommerce_begin_connect), only for an owner or admin, and only if the org has no live
--   account for that store.
-- * The store's server calls back with the key, with no session: the state is consumed in one
--   statement and the sealed key is kept as the flow's pending secret (woocommerce_store_pending).
--   No account exists yet.
-- * The person's browser returns: the pending key is taken out and deleted in one statement
--   (woocommerce_take_pending), the route checks the key against the store, and then either stores
--   the account (woocommerce_complete_connect) or burns the flow (woocommerce_abort_connect).
-- * A pending key older than ten minutes is deleted with its flow (woocommerce_purge_pending), by
--   every start and by auth_housekeeping(); and with its flow (cascade) whenever the flow goes.
-- The tenant role has no privilege on oauth_flows or connector_pending_secrets: these functions
-- are the only way in. The org is always the flow's; the functions that write check that the
-- session's org (app.org_id) is that org.
REVOKE ALL ON "connector_pending_secrets" FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "connector_pending_secrets" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TRIGGER connector_pending_secrets_same_org BEFORE INSERT OR UPDATE ON "connector_pending_secrets"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('flow_id:oauth_flows');
--> statement-breakpoint
-- A store's pending key lives ten minutes. Its flow goes with it (the key cascades), so a flow that
-- is consumed and has no pending key is always one whose key was taken (woocommerce_complete_connect
-- relies on that). auth_housekeeping() calls this every run, and so does every start, so a key whose
-- person never came back does not wait for the hourly run.
CREATE FUNCTION woocommerce_purge_pending() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  DELETE FROM public.oauth_flows f
   USING public.connector_pending_secrets p
   WHERE p.flow_id = f.id AND p.created_at < clock_timestamp() - interval '10 minutes'
$$;
--> statement-breakpoint
-- A person who may connect a store: oauth_connect_allowed (0083), and the user is still an owner or
-- admin of the org.
CREATE FUNCTION woocommerce_connect_allowed(p_org uuid, p_user uuid, p_session uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT public.oauth_connect_allowed(p_org, p_user, p_session)
     AND EXISTS (SELECT 1 FROM public.users u
                  WHERE u.id = p_user AND u.org_id = p_org AND u.role IN ('owner', 'admin'))
$$;
--> statement-breakpoint
-- `start`: 'begun', 'not_allowed' (not a live session of this user and org, not an owner or admin,
-- or the org is locked) or 'connector_exists' (the org has a live account for this store). The org
-- is the session's (app.org_id), never an argument; the host must be of the store shape (CHECK).
CREATE FUNCTION woocommerce_begin_connect(p_user uuid, p_session uuid, p_state_hash text,
  p_host text, p_ttl interval)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  t timestamptz := clock_timestamp();
  v_ip text;
BEGIN
  IF (p_user IS NOT NULL AND p_session IS NOT NULL AND p_host IS NOT NULL
      AND p_state_hash ~ '^[0-9a-f]{64}$'
      AND p_ttl > interval '0' AND p_ttl <= interval '10 minutes') IS NOT TRUE THEN
    RAISE EXCEPTION 'woocommerce_begin_connect: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF o IS NULL OR NOT public.woocommerce_connect_allowed(o, p_user, p_session) THEN
    RETURN 'not_allowed';
  END IF;
  IF EXISTS (SELECT 1 FROM public.connector_accounts a
              WHERE a.org_id = o AND a.provider = 'woocommerce' AND a.host = p_host
                AND a.revoked_at IS NULL) THEN
    RETURN 'connector_exists';
  END IF;
  PERFORM public.woocommerce_purge_pending();
  SELECT s.ip_hmac INTO v_ip FROM public.sessions s WHERE s.id = p_session;
  INSERT INTO public.oauth_flows (id, purpose, provider, state_hash, ip_hmac, created_at, expires_at,
                                  org_id, user_id, session_id, host)
    VALUES (gen_random_uuid(), 'woocommerce_connect', 'woocommerce', p_state_hash, v_ip, t, t + p_ttl,
            o, p_user, p_session, p_host);
  RETURN 'begun';
END
$$;
--> statement-breakpoint
-- Whose flow this state is, for the route to open the flow's org: `stage` is 'callback' while the
-- state is live and unused, 'return' once the store's key is pending. Any other flow: no row.
-- Consumes nothing.
CREATE FUNCTION woocommerce_find_connect(p_state_hash text)
RETURNS TABLE(org_id uuid, host text, stage text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT f.org_id, f.host,
         CASE WHEN f.consumed_at IS NULL THEN 'callback' ELSE 'return' END
    FROM public.oauth_flows f
   WHERE f.state_hash = p_state_hash AND f.purpose = 'woocommerce_connect'
     AND f.provider = 'woocommerce' AND f.expires_at > clock_timestamp()
     AND (f.consumed_at IS NULL
          OR EXISTS (SELECT 1 FROM public.connector_pending_secrets p WHERE p.flow_id = f.id))
$$;
--> statement-breakpoint
-- The store's callback, in one statement: the state is consumed (a state works once, also under
-- concurrent callbacks) and the sealed key becomes the flow's pending secret. 'stored', or
-- 'flow_invalid' (unknown, used or expired; nothing written). The key is sealed for the flow's org:
-- p_org and the session's org must both be the flow's, or the statement rolls back.
CREATE FUNCTION woocommerce_store_pending(p_state_hash text, p_org uuid, p_key_id text,
  p_nonce bytea, p_ciphertext bytea)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  f public.oauth_flows%ROWTYPE;
BEGIN
  IF (p_state_hash ~ '^[0-9a-f]{64}$'
      AND num_nulls(p_org, p_key_id, p_nonce, p_ciphertext) = 0) IS NOT TRUE THEN
    RAISE EXCEPTION 'woocommerce_store_pending: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  UPDATE public.oauth_flows x SET consumed_at = clock_timestamp()
    WHERE x.state_hash = p_state_hash AND x.purpose = 'woocommerce_connect'
      AND x.provider = 'woocommerce' AND x.consumed_at IS NULL AND x.expires_at > clock_timestamp()
    RETURNING x.* INTO f;
  IF f.id IS NULL THEN
    RETURN 'flow_invalid';
  END IF;
  IF p_org <> f.org_id OR public.app_current_org_id() IS DISTINCT FROM f.org_id THEN
    RAISE EXCEPTION 'woocommerce_store_pending: the key is not for the org of the flow'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO public.connector_pending_secrets (flow_id, org_id, key_id, nonce, ciphertext)
    VALUES (f.id, f.org_id, p_key_id, p_nonce, p_ciphertext);
  RETURN 'stored';
END
$$;
--> statement-breakpoint
-- The person's return, first statement: the pending key is deleted and handed to the route, once.
-- `outcome` is 'take' (with the key and the flow's host), 'not_allowed' (the flow's session is no
-- longer live, the user no longer an owner or admin, or the org is locked: the flow is burnt) or
-- 'flow_invalid' (no live flow of this state with a pending key; nothing changes). After 'take'
-- the flow has no pending key, so a second return finds nothing; the route then calls
-- woocommerce_complete_connect or woocommerce_abort_connect. A flow found expired here is burnt with
-- its key; 'flow_invalid' is also what the loser of two concurrent returns gets, so a route must
-- never abort on it.
CREATE FUNCTION woocommerce_take_pending(p_state_hash text)
RETURNS TABLE(outcome text, host text, key_id text, nonce bytea, ciphertext bytea)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  f public.oauth_flows%ROWTYPE;
  p public.connector_pending_secrets%ROWTYPE;
BEGIN
  IF (p_state_hash ~ '^[0-9a-f]{64}$') IS NOT TRUE THEN
    RAISE EXCEPTION 'woocommerce_take_pending: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT x.* INTO f FROM public.oauth_flows x
   WHERE x.state_hash = p_state_hash AND x.purpose = 'woocommerce_connect'
     AND x.provider = 'woocommerce' AND x.consumed_at IS NOT NULL
   FOR UPDATE;
  IF f.id IS NOT NULL AND f.expires_at <= clock_timestamp() THEN
    -- Expired at the return: the key goes at once, with its flow (spec §5 step 3).
    DELETE FROM public.oauth_flows x WHERE x.id = f.id;
    f := NULL;
  END IF;
  IF f.id IS NULL THEN
    RETURN QUERY SELECT 'flow_invalid'::text, NULL::text, NULL::text, NULL::bytea, NULL::bytea;
    RETURN;
  END IF;
  IF public.app_current_org_id() IS DISTINCT FROM f.org_id THEN
    RAISE EXCEPTION 'woocommerce_take_pending: the session is not in the org of the flow'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  DELETE FROM public.connector_pending_secrets x WHERE x.flow_id = f.id RETURNING x.* INTO p;
  IF p.flow_id IS NULL THEN
    RETURN QUERY SELECT 'flow_invalid'::text, NULL::text, NULL::text, NULL::bytea, NULL::bytea;
    RETURN;
  END IF;
  IF NOT public.woocommerce_connect_allowed(f.org_id, f.user_id, f.session_id) THEN
    DELETE FROM public.oauth_flows x WHERE x.id = f.id;
    RETURN QUERY SELECT 'not_allowed'::text, NULL::text, NULL::text, NULL::bytea, NULL::bytea;
    RETURN;
  END IF;
  RETURN QUERY SELECT 'take'::text, f.host, p.key_id, p.nonce, p.ciphertext;
END
$$;
--> statement-breakpoint
-- The person's return, last statement, after the key checked out against the store: the flow is
-- deleted (it works once) and the account and its secret are stored for the flow's org, host and
-- user. 'connected', 'not_allowed' (as in woocommerce_take_pending, re-checked here),
-- 'connector_exists' (the org got a live account for this store meanwhile) or 'flow_invalid' (no
-- flow of this state whose key was taken). p_org is the org the route sealed the key for; it and
-- the session's org must be the flow's, or the statement rolls back.
CREATE FUNCTION woocommerce_complete_connect(p_state_hash text, p_id uuid, p_org uuid,
  p_label text, p_key_id text, p_nonce bytea, p_ciphertext bytea)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  f public.oauth_flows%ROWTYPE;
  v_created timestamptz;
BEGIN
  IF (p_state_hash ~ '^[0-9a-f]{64}$'
      AND num_nulls(p_id, p_org, p_label, p_key_id, p_nonce, p_ciphertext) = 0) IS NOT TRUE THEN
    RAISE EXCEPTION 'woocommerce_complete_connect: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  DELETE FROM public.oauth_flows x
   WHERE x.state_hash = p_state_hash AND x.purpose = 'woocommerce_connect'
     AND x.provider = 'woocommerce' AND x.consumed_at IS NOT NULL
     -- The key checks after the take are bounded to five seconds each: a take is completed up to
     -- a minute after its flow's expiry, never later.
     AND x.expires_at > clock_timestamp() - interval '1 minute'
     AND NOT EXISTS (SELECT 1 FROM public.connector_pending_secrets p WHERE p.flow_id = x.id)
  RETURNING x.* INTO f;
  IF f.id IS NULL THEN
    RETURN 'flow_invalid';
  END IF;
  IF p_org <> f.org_id OR public.app_current_org_id() IS DISTINCT FROM f.org_id THEN
    RAISE EXCEPTION 'woocommerce_complete_connect: the account is not for the org of the flow'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT public.woocommerce_connect_allowed(f.org_id, f.user_id, f.session_id) THEN
    RETURN 'not_allowed';
  END IF;
  BEGIN
    INSERT INTO public.connector_accounts AS a (id, org_id, provider, label, host, credential_ref,
        created_by_user_id, read_scopes)
      VALUES (p_id, f.org_id, 'woocommerce', p_label, f.host, 'connector/' || p_id::text, f.user_id,
              NULL)
      RETURNING a.created_at INTO v_created;
    INSERT INTO public.connector_secrets (account_id, org_id, key_id, nonce, ciphertext, created_at)
      VALUES (p_id, f.org_id, p_key_id, p_nonce, p_ciphertext, v_created);
  EXCEPTION WHEN unique_violation THEN
    -- A live account of this org for this store (connector_accounts_live_site_unique), or the id
    -- is taken: nothing of this account is stored.
    RETURN 'connector_exists';
  END;
  RETURN 'connected';
END
$$;
--> statement-breakpoint
-- The person pressed "Deny", or the key failed its check: the flow of this state is deleted with
-- any pending key, whatever its stage. True if there was one. No org check: the state is the
-- credential, and the route matches it to the browser's cookie first.
CREATE FUNCTION woocommerce_abort_connect(p_state_hash text)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  WITH gone AS (
    DELETE FROM public.oauth_flows x
     WHERE x.state_hash = p_state_hash AND x.purpose = 'woocommerce_connect'
       AND x.provider = 'woocommerce'
    RETURNING 1)
  SELECT EXISTS (SELECT 1 FROM gone)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION woocommerce_purge_pending(), woocommerce_connect_allowed(uuid, uuid, uuid),
  woocommerce_begin_connect(uuid, uuid, text, text, interval), woocommerce_find_connect(text),
  woocommerce_store_pending(text, uuid, text, bytea, bytea), woocommerce_take_pending(text),
  woocommerce_complete_connect(text, uuid, uuid, text, text, bytea, bytea),
  woocommerce_abort_connect(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION woocommerce_begin_connect(uuid, uuid, text, text, interval),
  woocommerce_find_connect(text), woocommerce_store_pending(text, uuid, text, bytea, bytea),
  woocommerce_take_pending(text), woocommerce_complete_connect(text, uuid, uuid, text, text, bytea, bytea),
  woocommerce_abort_connect(text) TO levyrail_app;
--> statement-breakpoint
-- As in 0099, plus the sweep of pending WooCommerce keys.
CREATE OR REPLACE FUNCTION auth_housekeeping()
RETURNS TABLE (magic_link_tokens bigint, rate_limit_buckets bigint, sessions bigint, auth_events bigint,
  oauth_flows bigint, chat_link_codes bigint, email_checks bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  t timestamptz := pg_catalog.clock_timestamp();
  n_tokens bigint;
  n_buckets bigint;
  n_sessions bigint;
  n_events bigint;
  n_flows bigint;
  n_codes bigint;
  n_checks bigint;
BEGIN
  WITH old AS (
    SELECT m.id FROM public.magic_link_tokens m
    WHERE m.expires_at < t - interval '24 hours'
    ORDER BY m.expires_at LIMIT 10000 FOR UPDATE SKIP LOCKED
  ), gone AS (
    DELETE FROM public.magic_link_tokens m USING old WHERE m.id = old.id RETURNING 1
  ) SELECT count(*) INTO n_tokens FROM gone;

  -- No window is longer than a day (CHECK of 0029): the first condition is the index's, the
  -- second is the rule.
  WITH old AS (
    SELECT b.bucket, b.window_seconds, b.window_start FROM public.rate_limit_buckets b
    WHERE b.window_start < t - interval '24 hours'
      AND b.window_start + pg_catalog.make_interval(secs => b.window_seconds) < t - interval '24 hours'
    ORDER BY b.window_start LIMIT 10000 FOR UPDATE SKIP LOCKED
  ), gone AS (
    DELETE FROM public.rate_limit_buckets b USING old
    WHERE b.bucket = old.bucket AND b.window_seconds = old.window_seconds
      AND b.window_start = old.window_start
    RETURNING 1
  ) SELECT count(*) INTO n_buckets FROM gone;

  WITH old AS (
    SELECT s.id FROM public.sessions s
    WHERE least(s.expires_at, coalesce(s.revoked_at, s.expires_at)) < t - interval '2160 hours'
    ORDER BY s.expires_at LIMIT 10000 FOR UPDATE SKIP LOCKED
  ), gone AS (
    DELETE FROM public.sessions s USING old WHERE s.id = old.id RETURNING 1
  ) SELECT count(*) INTO n_sessions FROM gone;

  WITH old AS (
    SELECT e.id FROM public.auth_events e
    WHERE e.occurred_at < t - interval '2160 hours'
    ORDER BY e.occurred_at LIMIT 10000 FOR UPDATE SKIP LOCKED
  ), gone AS (
    DELETE FROM public.auth_events e USING old WHERE e.id = old.id RETURNING 1
  ) SELECT count(*) INTO n_events FROM gone;

  -- Every purpose (login, connect, slack_install), consumed or not: a state lives ten minutes.
  WITH old AS (
    SELECT f.id FROM public.oauth_flows f
    WHERE f.expires_at < t - interval '24 hours'
    ORDER BY f.expires_at LIMIT 10000 FOR UPDATE SKIP LOCKED
  ), gone AS (
    DELETE FROM public.oauth_flows f USING old WHERE f.id = old.id RETURNING 1
  ) SELECT count(*) INTO n_flows FROM gone;

  -- A link code lives at most ten minutes and works once: used or not, the row has no reader a day
  -- after its expiry.
  WITH old AS (
    SELECT l.id FROM public.chat_link_codes l
    WHERE l.expires_at < t - interval '24 hours'
    ORDER BY l.expires_at LIMIT 10000 FOR UPDATE SKIP LOCKED
  ), gone AS (
    DELETE FROM public.chat_link_codes l USING old WHERE l.id = old.id RETURNING 1
  ) SELECT count(*) INTO n_codes FROM gone;

  -- Only checks that were never used. A used row is the proof set_notification_settings (0075)
  -- reads for every saved e-mail destination: it stays until the erasure of the account. The
  -- second condition on used_at repeats the rule at the delete, in case the row was confirmed
  -- between the two (it cannot be after expiry, but the delete must not depend on that).
  WITH old AS (
    SELECT c.id FROM public.email_checks c
    WHERE c.used_at IS NULL AND c.expires_at < t - interval '24 hours'
    ORDER BY c.expires_at LIMIT 10000 FOR UPDATE SKIP LOCKED
  ), gone AS (
    DELETE FROM public.email_checks c USING old WHERE c.id = old.id AND c.used_at IS NULL RETURNING 1
  ) SELECT count(*) INTO n_checks FROM gone;

  -- A WooCommerce store's pending key (0143) lives ten minutes: older ones go with their flows.
  -- Not counted: the answer's columns stay as in 0099.
  PERFORM public.woocommerce_purge_pending();

  RETURN QUERY SELECT n_tokens, n_buckets, n_sessions, n_events, n_flows, n_codes, n_checks;
END
$$;
