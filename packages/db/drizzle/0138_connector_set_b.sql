-- Connector set B (levyrail-ops #1 7790102240; issue #1570 part A): the providers HubSpot,
-- Airtable and Mailchimp (pasted keys, C2), Discord and Teams (bindings, ADR-029 §2.4, ADR-030 §2.4).
-- * The provider values widen on connector_accounts and connector_evidence_keys.
-- * Two account fields, each gated by provider and set only at connect: provider_account_id
--   (HubSpot portal, Mailchimp account) and allowed_object_ids (Airtable bases, Mailchimp audiences).
--   connector_ids_ok() checks a list: its count, no null, distinct, each element's form.
-- * host forms: Mailchimp's data-center API host, a Discord guild id, a Teams tenant id.
-- * An org may bind several guilds or tenants (one live account per org, provider and host); a
--   Discord guild is bound to one org at a time across orgs (connector_accounts_discord_guild_unique).
-- * connect_connector_account() gains p_provider_account_id and p_allowed_object_ids (default
--   null; the 8-argument form of 0084 keeps working). Discord and Teams are refused here: they hold
--   no secret and are bound by their own function (the next migration).
-- * connector_secret_for(text, text) also returns the two fields: the worker reads the account's
--   list from the row, never from a payload (rule 2).
-- * Erasure: the new hosts get erased placeholders of their shape, and the erasure branch of
--   the account guard replaces provider_account_id and allowed_object_ids as well.
-- No new table, so no new RLS: the existing policies cover the new columns.
CREATE FUNCTION connector_ids_ok(ids text[], pattern text, max int) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT ids IS NOT NULL
     AND cardinality(ids) BETWEEN 1 AND max
     AND array_ndims(ids) = 1
     AND array_position(ids, NULL) IS NULL
     AND (SELECT count(DISTINCT x) FROM unnest(ids) x) = cardinality(ids)
     AND NOT EXISTS (SELECT 1 FROM unnest(ids) x WHERE x !~ pattern);
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION connector_ids_ok(text[], text, int) FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "connector_accounts" DROP CONSTRAINT "connector_accounts_provider_known";--> statement-breakpoint
ALTER TABLE "connector_accounts" DROP CONSTRAINT "connector_accounts_host";--> statement-breakpoint
ALTER TABLE "connector_evidence_keys" DROP CONSTRAINT "connector_evidence_keys_provider_known";--> statement-breakpoint
DROP INDEX "connector_accounts_live_unique";--> statement-breakpoint
DROP INDEX "connector_accounts_live_site_unique";--> statement-breakpoint
ALTER TABLE "connector_accounts" ADD COLUMN "provider_account_id" text;--> statement-breakpoint
ALTER TABLE "connector_accounts" ADD COLUMN "allowed_object_ids" text[];--> statement-breakpoint
CREATE UNIQUE INDEX "connector_accounts_discord_guild_unique" ON "connector_accounts" USING btree ("provider","host") WHERE "connector_accounts"."revoked_at" IS NULL AND "connector_accounts"."provider" = 'discord';--> statement-breakpoint
CREATE UNIQUE INDEX "connector_accounts_live_unique" ON "connector_accounts" USING btree ("org_id","provider") WHERE "connector_accounts"."revoked_at" IS NULL AND "connector_accounts"."provider" NOT IN ('search_console', 'discord', 'teams');--> statement-breakpoint
CREATE UNIQUE INDEX "connector_accounts_live_site_unique" ON "connector_accounts" USING btree ("org_id","provider","host") WHERE "connector_accounts"."revoked_at" IS NULL AND "connector_accounts"."provider" IN ('search_console', 'discord', 'teams');--> statement-breakpoint
ALTER TABLE "connector_accounts" ADD CONSTRAINT "connector_accounts_provider_account_id" CHECK (CASE "connector_accounts"."provider" WHEN 'hubspot'
        THEN "connector_accounts"."provider_account_id" IS NOT NULL AND "connector_accounts"."provider_account_id" ~ '^[0-9]{1,20}$'
        WHEN 'mailchimp'
        THEN "connector_accounts"."provider_account_id" IS NOT NULL AND "connector_accounts"."provider_account_id" ~ '^[0-9a-z]{1,64}$'
        ELSE "connector_accounts"."provider_account_id" IS NULL END);--> statement-breakpoint
ALTER TABLE "connector_accounts" ADD CONSTRAINT "connector_accounts_allowed_object_ids" CHECK (CASE "connector_accounts"."provider" WHEN 'airtable'
        THEN connector_ids_ok("connector_accounts"."allowed_object_ids", '^app[A-Za-z0-9]{14}$', 50)
        WHEN 'mailchimp'
        THEN connector_ids_ok("connector_accounts"."allowed_object_ids", '^[0-9a-z]{1,20}$', 20)
        ELSE "connector_accounts"."allowed_object_ids" IS NULL END);--> statement-breakpoint
ALTER TABLE "connector_accounts" ADD CONSTRAINT "connector_accounts_provider_known" CHECK ("connector_accounts"."provider" IN ('stripe', 'shopify', 'notion', 'gmail', 'slack', 'webflow', 'search_console', 'hubspot', 'airtable', 'mailchimp', 'discord', 'teams'));--> statement-breakpoint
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
        ELSE "connector_accounts"."host" IS NULL END);--> statement-breakpoint
ALTER TABLE "connector_evidence_keys" ADD CONSTRAINT "connector_evidence_keys_provider_known" CHECK ("connector_evidence_keys"."provider" IN ('stripe', 'shopify', 'notion', 'gmail', 'slack', 'webflow', 'search_console', 'hubspot', 'airtable', 'mailchimp', 'discord', 'teams'));
--> statement-breakpoint
DROP FUNCTION connect_connector_account(uuid, uuid, text, text, text, text, bytea, bytea, text[]);
--> statement-breakpoint
-- As in 0085, plus the two set B fields. Discord and Teams are refused (no secret; their own bind).
CREATE FUNCTION connect_connector_account(p_id uuid, p_actor_user uuid, p_provider text,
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
--> statement-breakpoint
REVOKE ALL ON FUNCTION connect_connector_account(uuid, uuid, text, text, text, text, bytea, bytea, text[], text, text[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION connect_connector_account(uuid, uuid, text, text, text, text, bytea, bytea, text[], text, text[]) TO levyrail_app;
--> statement-breakpoint
DROP FUNCTION connector_secret_for(text, text);
--> statement-breakpoint
-- As in 0086, plus the account's provider id and allowed list.
CREATE FUNCTION connector_secret_for(p_provider text, p_host text)
RETURNS TABLE (account_id uuid, org_id uuid, provider text, host text, key_id text, nonce bytea,
               ciphertext bytea, read_scopes text[], provider_account_id text,
               allowed_object_ids text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT a.id, a.org_id, a.provider, a.host, s.key_id, s.nonce, s.ciphertext, a.read_scopes,
         a.provider_account_id, a.allowed_object_ids
    FROM public.connector_accounts a
    JOIN public.connector_secrets s ON s.account_id = a.id AND s.org_id = a.org_id
   WHERE a.org_id = public.app_current_org_id() AND a.provider = p_provider AND a.revoked_at IS NULL
     AND (a.provider <> 'search_console' OR a.host = p_host)
     AND a.needs_reconnect_at IS NULL;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION connector_secret_for(text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION connector_secret_for(text, text) TO levyrail_app;
--> statement-breakpoint
-- Erasure (0085, 0086): an erased account keeps nothing of the customer's and still has the shape
-- its provider's CHECK asks for. Set B adds three hosts and two fields that name the customer's
-- account at the provider (as the Slack workspace id of 0087 does).
CREATE OR REPLACE FUNCTION connector_erased_host(p_provider text, p_id uuid, p_host text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE WHEN p_host IS NULL THEN NULL
              WHEN p_provider = 'search_console' THEN 'sc-domain:erased-' || p_id::text || '.invalid'
              WHEN p_provider = 'mailchimp' THEN 'zz0.api.mailchimp.com'
              WHEN p_provider = 'discord' THEN '00000000000000000'
              WHEN p_provider = 'teams' THEN '00000000-0000-0000-0000-000000000000'
              ELSE 'erased-' || p_id::text || '.myshopify.com' END
$$;
--> statement-breakpoint
-- As in 0086; the erasure branch also replaces the account id and the allowed objects at the
-- provider with placeholders of their provider's shape.
CREATE OR REPLACE FUNCTION guard_connector_account() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'connector_accounts: a row is never deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'connector_accounts: a new account is live' USING ERRCODE = 'check_violation';
    END IF;
    IF (SELECT u.org_id FROM public.users u WHERE u.id = NEW.created_by_user_id) IS DISTINCT FROM NEW.org_id THEN
      PERFORM public.reject_cross_org('created_by_user_id');
    END IF;
    NEW.created_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF current_setting('levyrail.erasure', true) = 'on' THEN
    IF EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = OLD.org_id)
       AND NEW.label = 'erased'
       AND NEW.host IS NOT DISTINCT FROM public.connector_erased_host(OLD.provider, OLD.id, OLD.host)
       AND NEW.revoked_at IS NOT NULL
       AND (OLD.revoked_at IS NULL
            OR (NEW.revoked_at = OLD.revoked_at AND NEW.revoked_by_user_id = OLD.revoked_by_user_id))
       AND (SELECT u.org_id FROM public.users u WHERE u.id = NEW.revoked_by_user_id) IS NOT DISTINCT FROM NEW.org_id
       AND (to_jsonb(NEW) - 'label' - 'host' - 'revoked_at' - 'revoked_by_user_id')
           = (to_jsonb(OLD) - 'label' - 'host' - 'revoked_at' - 'revoked_by_user_id') THEN
      NEW.provider_account_id := CASE WHEN OLD.provider_account_id IS NOT NULL THEN '0' END;
      NEW.allowed_object_ids := CASE WHEN OLD.allowed_object_ids IS NULL THEN NULL
        WHEN OLD.provider = 'airtable' THEN ARRAY['app00000000000000'] ELSE ARRAY['0'] END;
      RETURN NEW;
    END IF;
  END IF;
  -- The one other change: a live search_console account is marked needs_reconnect, once, on
  -- the database clock (ADR-011b §2.5). Nothing else of the row moves with it.
  IF OLD.needs_reconnect_at IS NULL AND NEW.needs_reconnect_at IS NOT NULL
     AND OLD.revoked_at IS NULL AND OLD.provider = 'search_console'
     AND (to_jsonb(NEW) - 'needs_reconnect_at') = (to_jsonb(OLD) - 'needs_reconnect_at') THEN
    NEW.needs_reconnect_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
     OR (to_jsonb(NEW) - 'revoked_at' - 'revoked_by_user_id')
        IS DISTINCT FROM (to_jsonb(OLD) - 'revoked_at' - 'revoked_by_user_id') THEN
    RAISE EXCEPTION 'connector_accounts: the only change is the revoke of a live account'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF (SELECT u.org_id FROM public.users u WHERE u.id = NEW.revoked_by_user_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM public.reject_cross_org('revoked_by_user_id');
  END IF;
  NEW.revoked_at := clock_timestamp();
  RETURN NEW;
END
$$;
