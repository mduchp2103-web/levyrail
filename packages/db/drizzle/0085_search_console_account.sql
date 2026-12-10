ALTER TABLE "connector_accounts" DROP CONSTRAINT "connector_accounts_provider_known";--> statement-breakpoint
ALTER TABLE "connector_accounts" DROP CONSTRAINT "connector_accounts_host";--> statement-breakpoint
ALTER TABLE "connector_evidence_keys" DROP CONSTRAINT "connector_evidence_keys_provider_known";--> statement-breakpoint
ALTER TABLE "oauth_flows" DROP CONSTRAINT "oauth_flows_purpose";--> statement-breakpoint
DROP INDEX "connector_accounts_live_unique";--> statement-breakpoint
CREATE UNIQUE INDEX "connector_accounts_live_site_unique" ON "connector_accounts" USING btree ("org_id","provider","host") WHERE "connector_accounts"."revoked_at" IS NULL AND "connector_accounts"."provider" = 'search_console';--> statement-breakpoint
CREATE UNIQUE INDEX "connector_accounts_live_unique" ON "connector_accounts" USING btree ("org_id","provider") WHERE "connector_accounts"."revoked_at" IS NULL AND "connector_accounts"."provider" <> 'search_console';--> statement-breakpoint
ALTER TABLE "connector_accounts" ADD CONSTRAINT "connector_accounts_provider_known" CHECK ("connector_accounts"."provider" IN ('stripe', 'shopify', 'notion', 'gmail', 'slack', 'webflow', 'search_console'));--> statement-breakpoint
ALTER TABLE "connector_accounts" ADD CONSTRAINT "connector_accounts_host" CHECK (CASE "connector_accounts"."provider" WHEN 'shopify'
        THEN "connector_accounts"."host" IS NOT NULL AND "connector_accounts"."host" ~ '^[a-z0-9][a-z0-9-]{0,59}\.myshopify\.com$'
        WHEN 'search_console'
        THEN "connector_accounts"."host" IS NOT NULL AND octet_length("connector_accounts"."host") <= 2048 AND "connector_accounts"."host" ~ '^(sc-domain:[a-z0-9.-]{1,253}|https://[^[:space:]]+/)$'
        ELSE "connector_accounts"."host" IS NULL END);--> statement-breakpoint
ALTER TABLE "connector_evidence_keys" ADD CONSTRAINT "connector_evidence_keys_provider_known" CHECK ("connector_evidence_keys"."provider" IN ('stripe', 'shopify', 'notion', 'gmail', 'slack', 'webflow', 'search_console'));--> statement-breakpoint
ALTER TABLE "oauth_flows" ADD CONSTRAINT "oauth_flows_purpose" CHECK (("oauth_flows"."purpose" = 'login' AND "oauth_flows"."provider" IN ('google', 'github') AND "oauth_flows"."org_id" IS NULL AND "oauth_flows"."user_id" IS NULL AND "oauth_flows"."session_id" IS NULL AND "oauth_flows"."host" IS NULL) OR ("oauth_flows"."purpose" = 'connect' AND "oauth_flows"."provider" IN ('notion', 'shopify', 'webflow', 'google') AND "oauth_flows"."org_id" IS NOT NULL AND "oauth_flows"."user_id" IS NOT NULL AND "oauth_flows"."session_id" IS NOT NULL AND CASE "oauth_flows"."provider" WHEN 'shopify' THEN "oauth_flows"."host" IS NOT NULL AND "oauth_flows"."host" ~ '^[a-z0-9][a-z0-9-]{0,59}\.myshopify\.com$' WHEN 'google' THEN "oauth_flows"."host" IS NOT NULL AND octet_length("oauth_flows"."host") <= 2048 AND "oauth_flows"."host" ~ '^(sc-domain:[a-z0-9.-]{1,253}|https://[^[:space:]]+/)$' ELSE "oauth_flows"."host" IS NULL END));--> statement-breakpoint
-- Hand-written from here (ADR-011b §2.1, §2.1a, §2.5; issue #953 item 3, first half).
-- * search_console: an account per site. host is the canonical site_url, which the route computes
--   (canonicalSearchConsoleSite); the CHECK only bounds its shape. One live account per
--   (org, provider, host); every other provider stays one per (org, provider).
-- * A search_console account is stored only by oauth_complete_connect of a 'google' flow, never
--   from a pasted key.
-- * Not here: needs_reconnect (the next migration).
--
-- The host an erased account is left with: nothing of the customer's, and still of the shape its
-- provider's CHECK asks for.
CREATE FUNCTION connector_erased_host(p_provider text, p_id uuid, p_host text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE WHEN p_host IS NULL THEN NULL
              WHEN p_provider = 'search_console' THEN 'sc-domain:erased-' || p_id::text || '.invalid'
              ELSE 'erased-' || p_id::text || '.myshopify.com' END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION connector_erased_host(text, uuid, text) FROM PUBLIC;
--> statement-breakpoint
-- As in 0068, with the erased host of the provider.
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
      RETURN NEW;
    END IF;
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
--> statement-breakpoint
-- As in 0079, with the erased host of the provider.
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
  -- 0077 (f2 §3, §5): the orgs' chat messages (a destination is a chat id or an address) and
  -- the prompts, before the identities they refer to.
  DELETE FROM public.chat_deliveries d WHERE d.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('chat_deliveries_deleted', n);
  DELETE FROM public.approval_prompts p WHERE p.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('approval_prompts_deleted', n);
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
  -- 0079 (F3 §3): the orgs' report branding (a name, a logo address and a footer the agency wrote).
  DELETE FROM public.report_branding b WHERE b.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('report_branding_deleted', n);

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
        host = public.connector_erased_host(a.provider, a.id, a.host),
        revoked_at = coalesce(a.revoked_at, at),
        revoked_by_user_id = coalesce(a.revoked_by_user_id, a.created_by_user_id)
    WHERE a.org_id = ANY (p_orgs)
      AND (a.revoked_at IS NULL OR a.label <> 'erased'
           OR a.host IS DISTINCT FROM public.connector_erased_host(a.provider, a.id, a.host));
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
--> statement-breakpoint
-- As in 0083, plus 'google' (host = the site) and the limit of ADR-011b §2.1.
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
      AND p_provider IN ('notion', 'shopify', 'webflow', 'google') AND p_state_hash ~ '^[0-9a-f]{64}$'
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
$$;
--> statement-breakpoint
-- As in 0084, plus 'google'.
CREATE OR REPLACE FUNCTION oauth_complete_connect(p_state_hash text, p_provider text, p_id uuid, p_org uuid,
  p_label text, p_host text, p_key_id text, p_nonce bytea, p_ciphertext bytea, p_read_scopes text[])
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  f public.oauth_flows%ROWTYPE;
  v_created timestamptz;
  v_provider text;
BEGIN
  IF (p_state_hash ~ '^[0-9a-f]{64}$' AND p_provider IN ('notion', 'shopify', 'webflow', 'google')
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
  -- A Google flow stores a search_console account of the flow's site: one per site, at most 50
  -- live per org (ADR-011b §2.1), counted under the org's lock so that two callbacks at once
  -- cannot store a 51st.
  v_provider := CASE p_provider WHEN 'google' THEN 'search_console' ELSE p_provider END;
  IF v_provider = 'search_console' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('search_console_accounts:' || f.org_id::text, 0));
    IF EXISTS (SELECT 1 FROM public.connector_accounts a
                WHERE a.org_id = f.org_id AND a.provider = v_provider AND a.host = f.host
                  AND a.revoked_at IS NULL) THEN
      RETURN 'connector_exists';
    END IF;
    IF (SELECT count(*) FROM public.connector_accounts a
         WHERE a.org_id = f.org_id AND a.provider = v_provider AND a.revoked_at IS NULL) >= 50 THEN
      RETURN 'connector_limit';
    END IF;
  ELSIF EXISTS (SELECT 1 FROM public.connector_accounts a
                 WHERE a.org_id = f.org_id AND a.provider = v_provider AND a.revoked_at IS NULL) THEN
    RETURN 'connector_exists';
  END IF;
  BEGIN
    INSERT INTO public.connector_accounts AS a (id, org_id, provider, label, host, credential_ref, created_by_user_id, read_scopes)
      VALUES (p_id, f.org_id, v_provider, p_label, f.host, 'connector/' || p_id::text, f.user_id,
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
-- As in 0084; search_console is refused here.
CREATE OR REPLACE FUNCTION connect_connector_account(p_id uuid, p_actor_user uuid, p_provider text,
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
  IF p_provider = 'search_console' THEN
    RAISE EXCEPTION 'connector account: a search_console account is connected through Google only'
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
-- As in 0084, but never a search_console account: an org has several, so its read names the site.
CREATE OR REPLACE FUNCTION connector_secret_for(p_provider text)
RETURNS TABLE (account_id uuid, org_id uuid, provider text, host text, key_id text, nonce bytea,
               ciphertext bytea, read_scopes text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT a.id, a.org_id, a.provider, a.host, s.key_id, s.nonce, s.ciphertext, a.read_scopes
    FROM public.connector_accounts a
    JOIN public.connector_secrets s ON s.account_id = a.id AND s.org_id = a.org_id
   WHERE a.org_id = public.app_current_org_id() AND a.provider = p_provider AND a.revoked_at IS NULL
     AND a.provider <> 'search_console';
$$;
--> statement-breakpoint
-- The sealed secret of the session's org's live account of one provider and, for search_console,
-- of one site (ADR-011b §2.5). Every other provider ignores the host.
CREATE FUNCTION connector_secret_for(p_provider text, p_host text)
RETURNS TABLE (account_id uuid, org_id uuid, provider text, host text, key_id text, nonce bytea,
               ciphertext bytea, read_scopes text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT a.id, a.org_id, a.provider, a.host, s.key_id, s.nonce, s.ciphertext, a.read_scopes
    FROM public.connector_accounts a
    JOIN public.connector_secrets s ON s.account_id = a.id AND s.org_id = a.org_id
   WHERE a.org_id = public.app_current_org_id() AND a.provider = p_provider AND a.revoked_at IS NULL
     AND (a.provider <> 'search_console' OR a.host = p_host);
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION connector_secret_for(text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION connector_secret_for(text, text) TO levyrail_app;
