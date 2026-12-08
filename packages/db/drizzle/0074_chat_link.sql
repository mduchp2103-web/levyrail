CREATE TABLE "chat_identities" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"external_id" text NOT NULL,
	"destination" text NOT NULL,
	"destination_label" text NOT NULL,
	"state" text NOT NULL,
	"linked_at" timestamp with time zone NOT NULL,
	"confirmed_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "chat_identities_provider_known" CHECK ("chat_identities"."provider" IN ('telegram', 'slack')),
	CONSTRAINT "chat_identities_state_known" CHECK ("chat_identities"."state" IN ('pending', 'live', 'revoked')),
	CONSTRAINT "chat_identities_shape" CHECK ("chat_identities"."external_id" ~ '^[!-~]{1,128}$' AND "chat_identities"."destination" ~ '^[!-~]{1,128}$' AND char_length("chat_identities"."destination_label") BETWEEN 1 AND 64 AND "chat_identities"."destination_label" !~ '[[:cntrl:]]'),
	CONSTRAINT "chat_identities_state_times" CHECK (("chat_identities"."state" = 'pending' AND "chat_identities"."confirmed_at" IS NULL AND "chat_identities"."revoked_at" IS NULL) OR ("chat_identities"."state" = 'live' AND "chat_identities"."confirmed_at" IS NOT NULL AND "chat_identities"."revoked_at" IS NULL) OR ("chat_identities"."state" = 'revoked' AND "chat_identities"."revoked_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "chat_link_codes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"code_hmac" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	CONSTRAINT "chat_link_codes_code_hmac_key" UNIQUE("code_hmac"),
	CONSTRAINT "chat_link_codes_provider_known" CHECK ("chat_link_codes"."provider" IN ('telegram', 'slack')),
	CONSTRAINT "chat_link_codes_shape" CHECK ("chat_link_codes"."code_hmac" ~ '^[0-9a-f]{64}$' AND "chat_link_codes"."expires_at" > "chat_link_codes"."created_at" AND "chat_link_codes"."expires_at" <= "chat_link_codes"."created_at" + interval '10 minutes')
);
--> statement-breakpoint
CREATE TABLE "chat_link_throttle" (
	"scope" text NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"wrong" integer NOT NULL,
	CONSTRAINT "chat_link_throttle_scope_hour_pk" PRIMARY KEY("scope","hour"),
	CONSTRAINT "chat_link_throttle_shape" CHECK ("chat_link_throttle"."wrong" >= 1 AND ("chat_link_throttle"."scope" = 'global' OR "chat_link_throttle"."scope" ~ '^[0-9a-f]{64}$'))
);
--> statement-breakpoint
ALTER TABLE "chat_identities" ADD CONSTRAINT "chat_identities_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_identities" ADD CONSTRAINT "chat_identities_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_link_codes" ADD CONSTRAINT "chat_link_codes_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_link_codes" ADD CONSTRAINT "chat_link_codes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "chat_identities_one_live_per_external" ON "chat_identities" USING btree ("provider","external_id") WHERE "chat_identities"."state" = 'live';--> statement-breakpoint
CREATE UNIQUE INDEX "chat_identities_one_live_per_user" ON "chat_identities" USING btree ("user_id","provider") WHERE "chat_identities"."state" = 'live';--> statement-breakpoint
CREATE INDEX "chat_identities_user_idx" ON "chat_identities" USING btree ("user_id","linked_at");--> statement-breakpoint
CREATE INDEX "chat_link_codes_user_idx" ON "chat_link_codes" USING btree ("user_id","expires_at");--> statement-breakpoint
-- Feature 2 slice a (docs/debut/f2-chat-approval-spec.md §2; interface #278 7495889124): linking
-- a chat account to a user.
-- * chat_link_codes: no runtime grant. chat_link_throttle: no runtime grant, no tenant.
-- * chat_identities: tenants read their org's rows; nobody writes directly.
-- * start_chat_link / confirm_chat_identity / revoke_chat_identity: the tenant role inside
--   `withOrg` (a dashboard session); the tenant is `app.org_id`, the user must be of that org.
-- * redeem_chat_link_code: the tenant role WITHOUT an org (the provider's webhook has no
--   credential): the code is the only key, guessing is throttled, and it answers one word.
-- * erasure_apply (body of 0072) also deletes the orgs' identities and link codes.
REVOKE ALL ON chat_link_codes, chat_identities, chat_link_throttle FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON chat_identities TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "chat_link_codes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "chat_link_throttle" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "chat_identities" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY chat_identities_tenant ON "chat_identities" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER chat_link_codes_same_org BEFORE INSERT ON "chat_link_codes"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('user_id:users');
--> statement-breakpoint
CREATE TRIGGER chat_identities_same_org BEFORE INSERT ON "chat_identities"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('user_id:users');
--> statement-breakpoint
-- Whoever writes: a new identity is pending; afterwards only the state moves, forward
-- (pending → live → revoked, pending → revoked), with its time; nothing else ever changes.
CREATE FUNCTION guard_chat_identity() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'pending' THEN
      RAISE EXCEPTION 'chat_identities: a new identity is pending' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.org_id, NEW.user_id, NEW.provider, NEW.external_id, NEW.destination, NEW.destination_label, NEW.linked_at)
       IS DISTINCT FROM
     (OLD.id, OLD.org_id, OLD.user_id, OLD.provider, OLD.external_id, OLD.destination, OLD.destination_label, OLD.linked_at)
     OR NOT ((OLD.state = 'pending' AND NEW.state IN ('live', 'revoked'))
             OR (OLD.state = 'live' AND NEW.state = 'revoked' AND NEW.confirmed_at IS NOT DISTINCT FROM OLD.confirmed_at)) THEN
    RAISE EXCEPTION 'chat_identities: only the state moves, and only forward' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER chat_identities_guard BEFORE INSERT OR UPDATE ON "chat_identities"
  FOR EACH ROW EXECUTE FUNCTION guard_chat_identity();
--> statement-breakpoint
-- f2 §2 step 1. At most three open codes per user; the lifetime is the caller's, 1 to 600 s.
-- Returns the expiry, or NULL for "too many open".
CREATE FUNCTION start_chat_link(p_user uuid, p_provider text, p_code_hmac text, p_ttl interval)
RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org uuid := public.app_current_org_id();
  t timestamptz := clock_timestamp();
BEGIN
  IF org IS NULL OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_user AND u.org_id = org) THEN
    RAISE EXCEPTION 'start_chat_link: not a user of this org' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_ttl IS NULL OR p_ttl < interval '1 second' OR p_ttl > interval '600 seconds' THEN
    RAISE EXCEPTION 'start_chat_link: the lifetime is 1 to 600 seconds' USING ERRCODE = 'check_violation';
  END IF;
  -- One at a time per user, so that the count below is the count the insert sees.
  PERFORM pg_advisory_xact_lock(hashtextextended('chat_link:' || p_user::text, 0));
  IF (SELECT count(*) FROM public.chat_link_codes l
        WHERE l.user_id = p_user AND l.used_at IS NULL AND l.expires_at > t) >= 3 THEN
    RETURN NULL;
  END IF;
  INSERT INTO public.chat_link_codes (id, org_id, user_id, provider, code_hmac, created_at, expires_at)
    VALUES (gen_random_uuid(), org, p_user, p_provider, p_code_hmac, t, t + p_ttl);
  RETURN t + p_ttl;
END
$$;
--> statement-breakpoint
-- f2 §2 steps 3 and 4, called by the provider's webhook with no org. One word comes back:
--   throttled  this account had 5 wrong codes this hour, or the system 200: nothing is looked
--              up and nothing is written (the bot answers nothing).
--   invalid    no open code of this provider has this HMAC (unknown, used, expired, another
--              provider's): counted for the account and for the system.
--   pending    the code is used up and a pending identity of its user exists. It decides
--              nothing until that person confirms it in the dashboard.
CREATE FUNCTION redeem_chat_link_code(p_provider text, p_external_id text, p_destination text, p_label text, p_code_hmac text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  t timestamptz := clock_timestamp();
  h timestamptz := date_trunc('hour', clock_timestamp());
  who text := encode(sha256(convert_to(p_provider || ':' || p_external_id, 'UTF8')), 'hex');
  code public.chat_link_codes%ROWTYPE;
BEGIN
  IF p_provider IS NULL OR p_external_id IS NULL OR p_destination IS NULL OR p_label IS NULL OR p_code_hmac IS NULL THEN
    RAISE EXCEPTION 'redeem_chat_link_code: every argument is needed' USING ERRCODE = 'check_violation';
  END IF;
  IF coalesce((SELECT x.wrong FROM public.chat_link_throttle x WHERE x.scope = who AND x.hour = h), 0) >= 5
     OR coalesce((SELECT x.wrong FROM public.chat_link_throttle x WHERE x.scope = 'global' AND x.hour = h), 0) >= 200 THEN
    RETURN 'throttled';
  END IF;
  UPDATE public.chat_link_codes l SET used_at = t
    WHERE l.code_hmac = p_code_hmac AND l.provider = p_provider AND l.used_at IS NULL AND l.expires_at > t
    RETURNING l.* INTO code;
  IF NOT FOUND THEN
    INSERT INTO public.chat_link_throttle AS x (scope, hour, wrong) VALUES (who, h, 1), ('global', h, 1)
      ON CONFLICT (scope, hour) DO UPDATE SET wrong = x.wrong + 1;
    RETURN 'invalid';
  END IF;
  INSERT INTO public.chat_identities (id, org_id, user_id, provider, external_id, destination, destination_label, state, linked_at)
    VALUES (gen_random_uuid(), code.org_id, code.user_id, p_provider, p_external_id, p_destination, p_label, 'pending', t);
  RETURN 'pending';
END
$$;
--> statement-breakpoint
-- f2 §2 step 4, by the person in the dashboard. `not_found`: not this user's, not of this org,
-- not pending, unknown (one answer). `conflict`: a live identity already holds this provider
-- account (in any org) or this user already has a live one of the provider (step 5).
CREATE FUNCTION confirm_chat_identity(p_user uuid, p_identity uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org uuid := public.app_current_org_id();
BEGIN
  IF org IS NULL THEN RETURN 'not_found'; END IF;
  BEGIN
    UPDATE public.chat_identities i SET state = 'live', confirmed_at = clock_timestamp()
      WHERE i.id = p_identity AND i.user_id = p_user AND i.org_id = org AND i.state = 'pending'
        AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = i.user_id AND u.org_id = org);
  EXCEPTION WHEN unique_violation THEN
    RETURN 'conflict';
  END;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  RETURN 'live';
END
$$;
--> statement-breakpoint
-- Revoked for good; a second call answers the same (idempotent by state).
CREATE FUNCTION revoke_chat_identity(p_user uuid, p_identity uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org uuid := public.app_current_org_id();
  was text;
BEGIN
  IF org IS NULL THEN RETURN 'not_found'; END IF;
  SELECT i.state INTO was FROM public.chat_identities i
    WHERE i.id = p_identity AND i.user_id = p_user AND i.org_id = org FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF was <> 'revoked' THEN
    UPDATE public.chat_identities i SET state = 'revoked', revoked_at = clock_timestamp() WHERE i.id = p_identity;
  END IF;
  RETURN 'revoked';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION guard_chat_identity(), start_chat_link(uuid, text, text, interval),
  redeem_chat_link_code(text, text, text, text, text), confirm_chat_identity(uuid, uuid),
  revoke_chat_identity(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION start_chat_link(uuid, text, text, interval),
  redeem_chat_link_code(text, text, text, text, text), confirm_chat_identity(uuid, uuid),
  revoke_chat_identity(uuid, uuid) TO levyrail_app;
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

