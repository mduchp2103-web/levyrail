CREATE TABLE "connector_account_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"reason" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	CONSTRAINT "connector_account_events_kind_known" CHECK ("connector_account_events"."kind" IN ('connector.needs_reconnect')),
	CONSTRAINT "connector_account_events_reason_known" CHECK ("connector_account_events"."reason" IN ('invalid_grant'))
);
--> statement-breakpoint
ALTER TABLE "connector_accounts" ADD COLUMN "needs_reconnect_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "connector_account_events" ADD CONSTRAINT "connector_account_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_account_events" ADD CONSTRAINT "connector_account_events_account_id_connector_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."connector_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "connector_account_events_org_idx" ON "connector_account_events" USING btree ("org_id","occurred_at");--> statement-breakpoint
ALTER TABLE "connector_accounts" ADD CONSTRAINT "connector_accounts_needs_reconnect" CHECK ("connector_accounts"."needs_reconnect_at" IS NULL OR "connector_accounts"."provider" = 'search_console');--> statement-breakpoint
-- Hand-written from here (ADR-011b §2.3, §2.5; issue #953 item 3, second half).
-- * connector_accounts.needs_reconnect_at: Google refused the stored grant (invalid_grant). Set
--   once, for a live search_console account, only by mark_connector_needs_reconnect(). A marked
--   account is not read again: connector_secret_for() does not return it, so the port answers
--   no_credential with no call. The person revokes it and connects anew (a new row).
-- * connector_account_events: append-only, written in the transaction of the mark (hard rule 3).
--   Tenants read their rows; nothing but the function writes. A kind, a closed reason and a
--   time, never a text: the erasure of an account keeps them.
REVOKE ALL ON connector_account_events FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON connector_account_events TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "connector_account_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY connector_account_events_read ON "connector_account_events" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER connector_account_events_same_org BEFORE INSERT ON "connector_account_events"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('account_id:connector_accounts');
--> statement-breakpoint
CREATE TRIGGER connector_account_events_append_only BEFORE UPDATE OR DELETE ON "connector_account_events"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER connector_account_events_no_truncate BEFORE TRUNCATE ON "connector_account_events"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- As in 0085, plus the mark.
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
--> statement-breakpoint
-- Marks an account of the session's org (app.org_id; never an argument) and writes its event.
-- 'refused' changes nothing: no org in the session, not a live search_console account of exactly
-- that org, or a reason outside the closed list. A second mark is 'already_marked': no second
-- event.
CREATE FUNCTION mark_connector_needs_reconnect(p_account uuid, p_reason text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  a public.connector_accounts%ROWTYPE;
BEGIN
  IF o IS NULL OR p_account IS NULL OR p_reason IS DISTINCT FROM 'invalid_grant' THEN
    RETURN 'refused';
  END IF;
  SELECT x.* INTO a FROM public.connector_accounts x
    WHERE x.id = p_account AND x.org_id = o AND x.provider = 'search_console'
      AND x.revoked_at IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'refused';
  END IF;
  IF a.needs_reconnect_at IS NOT NULL THEN
    RETURN 'already_marked';
  END IF;
  UPDATE public.connector_accounts x SET needs_reconnect_at = clock_timestamp()
    WHERE x.id = a.id RETURNING x.* INTO a;
  INSERT INTO public.connector_account_events (id, org_id, account_id, kind, reason, occurred_at)
    VALUES (gen_random_uuid(), o, a.id, 'connector.needs_reconnect', p_reason, a.needs_reconnect_at);
  RETURN 'marked';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION mark_connector_needs_reconnect(uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION mark_connector_needs_reconnect(uuid, text) TO levyrail_app;
--> statement-breakpoint
-- As in 0085, but never a marked account.
CREATE OR REPLACE FUNCTION connector_secret_for(p_provider text, p_host text)
RETURNS TABLE (account_id uuid, org_id uuid, provider text, host text, key_id text, nonce bytea,
               ciphertext bytea, read_scopes text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT a.id, a.org_id, a.provider, a.host, s.key_id, s.nonce, s.ciphertext, a.read_scopes
    FROM public.connector_accounts a
    JOIN public.connector_secrets s ON s.account_id = a.id AND s.org_id = a.org_id
   WHERE a.org_id = public.app_current_org_id() AND a.provider = p_provider AND a.revoked_at IS NULL
     AND (a.provider <> 'search_console' OR a.host = p_host)
     AND a.needs_reconnect_at IS NULL;
$$;
--> statement-breakpoint
-- As in 0085, plus: a Google flow is completed in READ COMMITTED only.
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
    -- The count below must see what the holder of the lock before us stored: only a statement
    -- of READ COMMITTED takes its snapshot after the lock (C4 on the 0085 review).
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'oauth_complete_connect: run it in READ COMMITTED'
        USING ERRCODE = 'feature_not_supported';
    END IF;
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
