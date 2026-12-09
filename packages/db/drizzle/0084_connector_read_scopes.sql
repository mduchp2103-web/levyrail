ALTER TABLE "connector_accounts" ADD COLUMN "read_scopes" text[];--> statement-breakpoint
ALTER TABLE "connector_accounts" ADD CONSTRAINT "connector_accounts_read_scopes" CHECK ("connector_accounts"."read_scopes" IS NULL OR ("connector_accounts"."provider" = 'shopify' AND "connector_accounts"."read_scopes" <@ ARRAY['read_orders', 'read_products', 'read_content']::text[] AND cardinality("connector_accounts"."read_scopes") <= 3));--> statement-breakpoint
-- F1 §5c (a), issue #1043: the Shopify read handles granted at connect, stored on the account so
-- the worker's port answers scope_missing with no network call.
-- * Only the three known handles can be stored, and only for Shopify (the CHECK above); no
--   write_* handle and no other read handle ever reaches the column.
-- * NULL or empty means no scope: never an implied grant.
-- * The column is written at connect and never changes: guard_connector_account() compares the
--   whole row but revoked_at and revoked_by_user_id (and label and host under erasure).
-- Accounts connected before this migration: F1 §5b guaranteed read_orders at connect, and nothing
-- more. The guard allows no such change, so it is off for this one statement.
ALTER TABLE "connector_accounts" DISABLE TRIGGER connector_accounts_guard;
--> statement-breakpoint
UPDATE "connector_accounts" SET read_scopes = ARRAY['read_orders'] WHERE provider = 'shopify';
--> statement-breakpoint
ALTER TABLE "connector_accounts" ENABLE TRIGGER connector_accounts_guard;
--> statement-breakpoint
-- The stored form of a list of handles: distinct and sorted; NULL stays NULL. It filters nothing:
-- a handle outside the three is refused by the table's CHECK, never dropped in silence.
CREATE FUNCTION connector_read_scopes(p text[]) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE WHEN p IS NULL THEN NULL
              ELSE ARRAY(SELECT DISTINCT x FROM unnest(p) AS x ORDER BY x) END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION connector_read_scopes(text[]) FROM PUBLIC;
--> statement-breakpoint
-- As in 0059, plus the granted read handles (NULL for every provider but Shopify).
CREATE FUNCTION connect_connector_account(p_id uuid, p_actor_user uuid, p_provider text,
  p_label text, p_host text, p_key_id text, p_nonce bytea, p_ciphertext bytea, p_read_scopes text[])
RETURNS public.connector_accounts
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  r public.connector_accounts%ROWTYPE;
BEGIN
  IF o IS NULL OR NOT EXISTS (SELECT 1 FROM public.organizations g WHERE g.id = o) THEN
    RAISE EXCEPTION 'connector account: no organization in this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_actor_user IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_actor_user AND u.org_id = o) THEN
    RAISE EXCEPTION 'connector account: the actor is not a user of the organization of this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF num_nulls(p_id, p_provider, p_label, p_key_id, p_nonce, p_ciphertext) > 0 THEN
    RAISE EXCEPTION 'connector account: id, provider, label and the sealed secret are required'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM public.connector_accounts a
              WHERE a.org_id = o AND a.provider = p_provider AND a.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'connector account: this provider is already connected'
      USING ERRCODE = 'unique_violation';
  END IF;
  INSERT INTO public.connector_accounts AS a (id, org_id, provider, label, host, credential_ref, created_by_user_id, read_scopes)
    VALUES (p_id, o, p_provider, p_label, p_host, 'connector/' || p_id::text, p_actor_user,
            public.connector_read_scopes(p_read_scopes))
    RETURNING a.* INTO r;
  INSERT INTO public.connector_secrets (account_id, org_id, key_id, nonce, ciphertext, created_at)
    VALUES (p_id, o, p_key_id, p_nonce, p_ciphertext, r.created_at);
  RETURN r;
END
$$;
--> statement-breakpoint
-- The 0059 signature stays, with its grant, as the same connect with no handle stored.
CREATE OR REPLACE FUNCTION connect_connector_account(p_id uuid, p_actor_user uuid, p_provider text,
  p_label text, p_host text, p_key_id text, p_nonce bytea, p_ciphertext bytea)
RETURNS public.connector_accounts
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT * FROM public.connect_connector_account(p_id, p_actor_user, p_provider, p_label, p_host,
                                                 p_key_id, p_nonce, p_ciphertext, NULL::text[]);
$$;
--> statement-breakpoint
DROP FUNCTION oauth_complete_connect(text, text, uuid, uuid, text, text, text, bytea, bytea);
--> statement-breakpoint
-- As in 0083, plus the granted read handles. A refused list rolls the statement back, the
-- consumption of the flow included.
CREATE FUNCTION oauth_complete_connect(p_state_hash text, p_provider text, p_id uuid, p_org uuid,
  p_label text, p_host text, p_key_id text, p_nonce bytea, p_ciphertext bytea, p_read_scopes text[])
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
    INSERT INTO public.connector_accounts AS a (id, org_id, provider, label, host, credential_ref, created_by_user_id, read_scopes)
      VALUES (p_id, f.org_id, p_provider, p_label, f.host, 'connector/' || p_id::text, f.user_id,
              public.connector_read_scopes(p_read_scopes))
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
DROP FUNCTION connector_secret_for(text);
--> statement-breakpoint
-- As in 0059, plus the account's read handles.
CREATE FUNCTION connector_secret_for(p_provider text)
RETURNS TABLE (account_id uuid, org_id uuid, provider text, host text, key_id text, nonce bytea,
               ciphertext bytea, read_scopes text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT a.id, a.org_id, a.provider, a.host, s.key_id, s.nonce, s.ciphertext, a.read_scopes
    FROM public.connector_accounts a
    JOIN public.connector_secrets s ON s.account_id = a.id AND s.org_id = a.org_id
   WHERE a.org_id = public.app_current_org_id() AND a.provider = p_provider AND a.revoked_at IS NULL;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION
  connect_connector_account(uuid, uuid, text, text, text, text, bytea, bytea, text[]),
  oauth_complete_connect(text, text, uuid, uuid, text, text, text, bytea, bytea, text[]),
  connector_secret_for(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION
  connect_connector_account(uuid, uuid, text, text, text, text, bytea, bytea, text[]),
  oauth_complete_connect(text, text, uuid, uuid, text, text, text, bytea, bytea, text[]),
  connector_secret_for(text) TO levyrail_app;
