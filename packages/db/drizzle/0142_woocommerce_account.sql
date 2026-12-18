-- WooCommerce, the account (issue #1669, part A; ADR-011c §2 items 1 and 3; F1 §5).
-- * `woocommerce` is a provider of connector_accounts and connector_evidence_keys.
-- * Its host is the store's host name: lower case, at least two labels, no port, scheme or path,
--   at most 200 bytes, and a last label that is not a number (no IPv4 literal in any of its
--   forms: `127.0.0.1`, `127.1`, `0x7f.0.0.1`). The database is the last line; the API and the
--   bounded read also refuse a private address and Levyrail's own hosts (ADR-011c §2 item 4).
-- * An org holds one live account per store, as per Search Console site; there is NO uniqueness
--   of a store across orgs (ADR-011c §2 item 3): two orgs may each hold their own key.
-- * connector_secret_for(provider, host) selects a woocommerce account by host, as for Search
--   Console; with no host it finds none. The older one-argument form never returns one.
-- * An erased woocommerce account gets a host of its own shape.
-- * connect_connector_account() refuses woocommerce: a store's key arrives only through the
--   store-called hand-off (part B), never from a form (ADR-011c §2 item 1).
-- No new table, so no new RLS: the existing policies cover the new rows.
ALTER TABLE "connector_accounts" DROP CONSTRAINT "connector_accounts_provider_known";--> statement-breakpoint
ALTER TABLE "connector_accounts" DROP CONSTRAINT "connector_accounts_host";--> statement-breakpoint
ALTER TABLE "connector_evidence_keys" DROP CONSTRAINT "connector_evidence_keys_provider_known";--> statement-breakpoint
DROP INDEX "connector_accounts_live_unique";--> statement-breakpoint
DROP INDEX "connector_accounts_live_site_unique";--> statement-breakpoint
CREATE UNIQUE INDEX "connector_accounts_live_unique" ON "connector_accounts" USING btree ("org_id","provider") WHERE "connector_accounts"."revoked_at" IS NULL AND "connector_accounts"."provider" NOT IN ('search_console', 'discord', 'teams', 'woocommerce');--> statement-breakpoint
CREATE UNIQUE INDEX "connector_accounts_live_site_unique" ON "connector_accounts" USING btree ("org_id","provider","host") WHERE "connector_accounts"."revoked_at" IS NULL AND "connector_accounts"."provider" IN ('search_console', 'discord', 'teams', 'woocommerce');--> statement-breakpoint
ALTER TABLE "connector_accounts" ADD CONSTRAINT "connector_accounts_provider_known" CHECK ("connector_accounts"."provider" IN ('stripe', 'shopify', 'notion', 'gmail', 'slack', 'webflow', 'search_console', 'hubspot', 'airtable', 'mailchimp', 'discord', 'teams', 'woocommerce'));--> statement-breakpoint
ALTER TABLE "connector_accounts" ADD CONSTRAINT "connector_accounts_host" CHECK (CASE "connector_accounts"."provider" WHEN 'shopify'
        THEN "connector_accounts"."host" IS NOT NULL AND "connector_accounts"."host" ~ '^[a-z0-9][a-z0-9-]{0,59}\.myshopify\.com$'
        WHEN 'search_console'
        THEN "connector_accounts"."host" IS NOT NULL AND octet_length("connector_accounts"."host") <= 2048 AND "connector_accounts"."host" ~ '^(sc-domain:[a-z0-9.-]{1,253}|https://[^[:space:]]+/)$'
        WHEN 'mailchimp'
        THEN "connector_accounts"."host" IS NOT NULL AND "connector_accounts"."host" ~ '^[a-z]{2,3}[0-9]{1,2}\.api\.mailchimp\.com$'
        WHEN 'discord'
        THEN "connector_accounts"."host" IS NOT NULL AND "connector_accounts"."host" ~ '^[0-9]{17,20}$'
        WHEN 'teams'
        THEN "connector_accounts"."host" IS NOT NULL AND "connector_accounts"."host" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        WHEN 'woocommerce'
        THEN "connector_accounts"."host" IS NOT NULL AND octet_length("connector_accounts"."host") <= 200 AND "connector_accounts"."host" ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$' AND "connector_accounts"."host" !~ '\.(0x[0-9a-f]*|[0-9]+)$'
        ELSE "connector_accounts"."host" IS NULL END);--> statement-breakpoint
ALTER TABLE "connector_evidence_keys" ADD CONSTRAINT "connector_evidence_keys_provider_known" CHECK ("connector_evidence_keys"."provider" IN ('stripe', 'shopify', 'notion', 'gmail', 'slack', 'webflow', 'search_console', 'hubspot', 'airtable', 'mailchimp', 'discord', 'teams', 'woocommerce'));
--> statement-breakpoint
-- As in 0138, plus woocommerce selected by host.
CREATE OR REPLACE FUNCTION connector_secret_for(p_provider text, p_host text)
RETURNS TABLE (account_id uuid, org_id uuid, provider text, host text, key_id text, nonce bytea,
               ciphertext bytea, read_scopes text[], provider_account_id text,
               allowed_object_ids text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT a.id, a.org_id, a.provider, a.host, s.key_id, s.nonce, s.ciphertext, a.read_scopes,
         a.provider_account_id, a.allowed_object_ids
    FROM public.connector_accounts a
    JOIN public.connector_secrets s ON s.account_id = a.id AND s.org_id = a.org_id
   WHERE a.org_id = public.app_current_org_id() AND a.provider = p_provider AND a.revoked_at IS NULL
     AND (a.provider NOT IN ('search_console', 'woocommerce') OR a.host = p_host)
     AND a.needs_reconnect_at IS NULL;
$$;
--> statement-breakpoint
-- As in 0085, and never a woocommerce account either: an org has several, so its read names the store.
CREATE OR REPLACE FUNCTION connector_secret_for(p_provider text)
RETURNS TABLE (account_id uuid, org_id uuid, provider text, host text, key_id text, nonce bytea,
               ciphertext bytea, read_scopes text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT a.id, a.org_id, a.provider, a.host, s.key_id, s.nonce, s.ciphertext, a.read_scopes
    FROM public.connector_accounts a
    JOIN public.connector_secrets s ON s.account_id = a.id AND s.org_id = a.org_id
   WHERE a.org_id = public.app_current_org_id() AND a.provider = p_provider AND a.revoked_at IS NULL
     AND a.provider NOT IN ('search_console', 'woocommerce');
$$;
--> statement-breakpoint
-- As in 0138, plus a woocommerce placeholder of the store host's shape.
CREATE OR REPLACE FUNCTION connector_erased_host(p_provider text, p_id uuid, p_host text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE WHEN p_host IS NULL THEN NULL
              WHEN p_provider = 'search_console' THEN 'sc-domain:erased-' || p_id::text || '.invalid'
              WHEN p_provider = 'mailchimp' THEN 'zz0.api.mailchimp.com'
              WHEN p_provider = 'discord' THEN '00000000000000000'
              WHEN p_provider = 'teams' THEN '00000000-0000-0000-0000-000000000000'
              WHEN p_provider = 'woocommerce' THEN 'erased-' || p_id::text || '.invalid'
              ELSE 'erased-' || p_id::text || '.myshopify.com' END
$$;
--> statement-breakpoint
-- As in 0138, plus the refusal of woocommerce.
CREATE OR REPLACE FUNCTION connect_connector_account(p_id uuid, p_actor_user uuid, p_provider text,
  p_label text, p_host text, p_key_id text, p_nonce bytea, p_ciphertext bytea, p_read_scopes text[],
  p_provider_account_id text DEFAULT NULL, p_allowed_object_ids text[] DEFAULT NULL)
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
  IF p_provider = 'search_console' THEN
    RAISE EXCEPTION 'connector account: a search_console account is connected through Google only'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_provider = 'woocommerce' THEN
    RAISE EXCEPTION 'connector account: a woocommerce key arrives only through the store''s callback'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_provider IN ('discord', 'teams') THEN
    RAISE EXCEPTION 'connector account: a discord or teams account holds no secret and is bound, not connected here'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM public.connector_accounts a
              WHERE a.org_id = o AND a.provider = p_provider AND a.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'connector account: this provider is already connected'
      USING ERRCODE = 'unique_violation';
  END IF;
  INSERT INTO public.connector_accounts AS a (id, org_id, provider, label, host, credential_ref,
      created_by_user_id, read_scopes, provider_account_id, allowed_object_ids)
    VALUES (p_id, o, p_provider, p_label, p_host, 'connector/' || p_id::text, p_actor_user,
            public.connector_read_scopes(p_read_scopes), p_provider_account_id, p_allowed_object_ids)
    RETURNING a.* INTO r;
  INSERT INTO public.connector_secrets (account_id, org_id, key_id, nonce, ciphertext, created_at)
    VALUES (p_id, o, p_key_id, p_nonce, p_ciphertext, r.created_at);
  RETURN r;
END
$$;
