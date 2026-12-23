CREATE TABLE "verification_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"verification_id" uuid NOT NULL,
	"type" text NOT NULL,
	"data" jsonb NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	CONSTRAINT "verification_events_type_known" CHECK ("verification_events"."type" IN ('verify_only.created', 'verify_only.completed', 'verify_only.rechecked')),
	CONSTRAINT "verification_events_data" CHECK (jsonb_typeof("verification_events"."data") = 'object' AND octet_length("verification_events"."data"::text) <= 4096)
);
--> statement-breakpoint
CREATE TABLE "verifications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"agent_id" uuid,
	"api_key_id" uuid,
	"created_by_user_id" uuid,
	"type" text NOT NULL,
	"provider" text NOT NULL,
	"account_id" uuid,
	"object_id" text,
	"since" timestamp with time zone NOT NULL,
	"tier" text NOT NULL,
	"wait" text NOT NULL,
	"external" jsonb,
	"idempotency_key" text,
	"request_sha256" text,
	"expected_sha256" text NOT NULL,
	"payload" jsonb,
	"state" text NOT NULL,
	"verdict" text,
	"code" text,
	"failed" text,
	"matched_by" text,
	"decided_at" timestamp with time zone,
	"duplicate_of" uuid,
	"rechecks_of" uuid,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "verifications_tier_known" CHECK ("verifications"."tier" IN ('lite', 'full')),
	CONSTRAINT "verifications_wait_known" CHECK ("verifications"."wait" IN ('sync', 'async')),
	CONSTRAINT "verifications_state_known" CHECK ("verifications"."state" IN ('reading', 'done')),
	CONSTRAINT "verifications_verdict_known" CHECK ("verifications"."verdict" IS NULL OR "verifications"."verdict" IN ('VERIFIED', 'MISMATCH', 'NOT_FOUND', 'PENDING', 'UNVERIFIABLE')),
	CONSTRAINT "verifications_matched_by_known" CHECK ("verifications"."matched_by" IS NULL OR "verifications"."matched_by" IN ('reported', 'search')),
	CONSTRAINT "verifications_shape" CHECK ("verifications"."type" ~ '^[a-z][a-z0-9_]{0,31}\.[a-z][a-z0-9_]{0,63}$' AND "verifications"."provider" ~ '^[a-z][a-z0-9_]{0,31}$'
        AND ("verifications"."object_id" IS NULL OR ("verifications"."object_id" ~ '^[!-~]+$' AND octet_length("verifications"."object_id") <= 512))
        AND "verifications"."expected_sha256" ~ '^[0-9a-f]{64}$'
        AND ("verifications"."external" IS NULL OR (jsonb_typeof("verifications"."external") = 'object' AND octet_length("verifications"."external"::text) <= 1024))
        AND ("verifications"."payload" IS NULL OR (jsonb_typeof("verifications"."payload") = 'object' AND octet_length("verifications"."payload"::text) <= 65536))),
	CONSTRAINT "verifications_caller" CHECK (("verifications"."agent_id" IS NOT NULL AND "verifications"."api_key_id" IS NOT NULL AND "verifications"."created_by_user_id" IS NULL)
        OR ("verifications"."agent_id" IS NULL AND "verifications"."created_by_user_id" IS NOT NULL)),
	CONSTRAINT "verifications_request" CHECK (("verifications"."rechecks_of" IS NULL) = ("verifications"."idempotency_key" IS NOT NULL)
        AND ("verifications"."idempotency_key" IS NULL) = ("verifications"."request_sha256" IS NULL)
        AND ("verifications"."idempotency_key" IS NULL OR ("verifications"."idempotency_key" ~ '^[!-~]+$' AND octet_length("verifications"."idempotency_key") <= 300))
        AND ("verifications"."request_sha256" IS NULL OR "verifications"."request_sha256" ~ '^[0-9a-f]{64}$')),
	CONSTRAINT "verifications_verdict" CHECK (("verifications"."state" = 'done') = ("verifications"."verdict" IS NOT NULL)
        AND coalesce("verifications"."verdict" <> 'VERIFIED', false) = ("verifications"."code" IS NOT NULL)
        AND ("verifications"."verdict" IS NULL) = ("verifications"."decided_at" IS NULL)
        AND ("verifications"."code" IS NULL OR "verifications"."code" ~ '^[a-z][a-z0-9_]{0,63}$')
        AND ("verifications"."verdict" IS DISTINCT FROM 'MISMATCH' OR "verifications"."failed" IS NOT NULL)
        AND ("verifications"."failed" IS NULL OR coalesce("verifications"."verdict" <> 'VERIFIED', false))
        AND ("verifications"."failed" IS NULL OR "verifications"."failed" ~ '^[a-z][a-z0-9_]{0,63}$')
        AND ("verifications"."verdict" IS NOT NULL OR "verifications"."matched_by" IS NULL)
        AND ("verifications"."duplicate_of" IS NULL OR "verifications"."verdict" = 'VERIFIED')
        AND "verifications"."duplicate_of" IS DISTINCT FROM "verifications"."id" AND "verifications"."rechecks_of" IS DISTINCT FROM "verifications"."id")
);
--> statement-breakpoint
ALTER TABLE "verification_events" ADD CONSTRAINT "verification_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_events" ADD CONSTRAINT "verification_events_verification_id_verifications_id_fk" FOREIGN KEY ("verification_id") REFERENCES "public"."verifications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verifications" ADD CONSTRAINT "verifications_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verifications" ADD CONSTRAINT "verifications_agent_id_action_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."action_agents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verifications" ADD CONSTRAINT "verifications_api_key_id_api_keys_id_fk" FOREIGN KEY ("api_key_id") REFERENCES "public"."api_keys"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verifications" ADD CONSTRAINT "verifications_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verifications" ADD CONSTRAINT "verifications_account_id_connector_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."connector_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verifications" ADD CONSTRAINT "verifications_duplicate_of_verifications_id_fk" FOREIGN KEY ("duplicate_of") REFERENCES "public"."verifications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verifications" ADD CONSTRAINT "verifications_rechecks_of_verifications_id_fk" FOREIGN KEY ("rechecks_of") REFERENCES "public"."verifications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "verification_events_verification_idx" ON "verification_events" USING btree ("verification_id","occurred_at");--> statement-breakpoint
CREATE UNIQUE INDEX "verifications_agent_key" ON "verifications" USING btree ("org_id","agent_id","idempotency_key") WHERE "verifications"."agent_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "verifications_person_key" ON "verifications" USING btree ("org_id","idempotency_key") WHERE "verifications"."agent_id" IS NULL AND "verifications"."idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "verifications_org_created_idx" ON "verifications" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "verifications_object_idx" ON "verifications" USING btree ("org_id","provider","account_id","object_id");--> statement-breakpoint
CREATE INDEX "verifications_rechecks_idx" ON "verifications" USING btree ("rechecks_of");--> statement-breakpoint
-- Hand-written from here. ADR-032 §3.9 (verify only), the tables; their functions follow in the
-- next migration.
-- * A tenant role reads its org's rows (RLS, app_org_visible) and writes none: every write is by
--   an owner function (a guard refuses any other writer, even after a grant added by mistake).
-- * verifications: a new row is `reading`, on the database clock. Its one change of state is
--   `reading` → `done`, which writes the verdict, its code, `failed`, `matched_by`, `duplicate_of`
--   and `decided_at` (database clock) once, and may clear `payload`. After that the only change is
--   clearing `payload` (§3.5), or the erasure of `payload` and `external` (erasure_apply, below).
--   No row is deleted.
-- * The account is of the row's org and provider; a re-check names a `done` verification of the
--   same org, type, provider, account, object, `since`, `expected_sha256` and caller (§3.7).
-- * verification_events: append-only, of a verification of the same org, on the database clock.
REVOKE ALL ON "verifications", "verification_events" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON "verifications", "verification_events" TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "verifications" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "verification_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY verifications_read ON "verifications" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE POLICY verification_events_read ON "verification_events" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
-- True when the caller is the owner of p_tbl, as an owner function runs.
CREATE FUNCTION verification_writer_is_owner(p_tbl regclass) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT current_user = (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
                          WHERE c.oid = p_tbl);
$$;
--> statement-breakpoint
CREATE FUNCTION verifications_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  orig public.verifications%ROWTYPE;
  fixed text[] := ARRAY['id', 'org_id', 'agent_id', 'api_key_id', 'created_by_user_id', 'type',
    'provider', 'account_id', 'object_id', 'since', 'tier', 'wait', 'external', 'idempotency_key',
    'request_sha256', 'expected_sha256', 'rechecks_of', 'created_at'];
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'verifications: a verification is never deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT public.verification_writer_is_owner('public.verifications'::regclass) THEN
    RAISE EXCEPTION 'verifications: written by the verification functions only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'reading' OR NEW.duplicate_of IS NOT NULL THEN
      RAISE EXCEPTION 'verifications: a new verification is reading, with no verdict'
        USING ERRCODE = 'check_violation';
    END IF;
    -- The key is the caller's own: an agent key of this agent, or a human key of this person, and
    -- never a sandbox key (ADR-032 §3.2: sandbox_not_verifiable). A person's idempotency key is
    -- stored as user:<user id>:<key> (§3.2).
    -- (A row with no caller at all is left to the verifications_caller CHECK.)
    IF NEW.api_key_id IS NOT NULL AND num_nonnulls(NEW.agent_id, NEW.created_by_user_id) > 0
       AND NOT EXISTS (
         SELECT 1 FROM public.api_keys k
          WHERE k.id = NEW.api_key_id AND NOT k.sandbox
            AND k.agent_id IS NOT DISTINCT FROM NEW.agent_id
            AND (NEW.agent_id IS NOT NULL OR k.user_id = NEW.created_by_user_id)) THEN
      RAISE EXCEPTION 'verifications: the key is not the caller''s' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.agent_id IS NULL AND NEW.created_by_user_id IS NOT NULL AND NEW.idempotency_key IS NOT NULL
       AND left(NEW.idempotency_key, 42) IS DISTINCT FROM 'user:' || NEW.created_by_user_id::text || ':' THEN
      RAISE EXCEPTION 'verifications: a person''s key is user:<user id>:<key>' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.account_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM public.connector_accounts a
          WHERE a.id = NEW.account_id AND a.org_id = NEW.org_id AND a.provider = NEW.provider) THEN
      PERFORM public.reject_cross_org('account_id');
    END IF;
    IF NEW.rechecks_of IS NOT NULL THEN
      SELECT * INTO orig FROM public.verifications v WHERE v.id = NEW.rechecks_of;
      -- §3.7: a full verification's re-checks link to it, never to another re-check.
      IF orig.state IS DISTINCT FROM 'done' OR orig.rechecks_of IS NOT NULL
         OR orig.tier <> 'full' OR NEW.tier <> 'full'
         OR (orig.org_id, orig.type, orig.provider, orig.account_id, orig.object_id, orig.since,
             orig.expected_sha256, orig.agent_id, orig.api_key_id, orig.created_by_user_id)
            IS DISTINCT FROM
            (NEW.org_id, NEW.type, NEW.provider, NEW.account_id, NEW.object_id, NEW.since,
             NEW.expected_sha256, NEW.agent_id, NEW.api_key_id, NEW.created_by_user_id) THEN
        RAISE EXCEPTION 'verifications: a re-check repeats a done verification of the same claim and caller'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    NEW.created_at := clock_timestamp();
    RETURN NEW;
  END IF;
  -- The erasure (erasure_apply): payload and external of an erased org become the tombstone.
  IF current_setting('levyrail.erasure', true) = 'on'
     AND EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = OLD.org_id)
     AND (to_jsonb(NEW) - 'payload' - 'external') = (to_jsonb(OLD) - 'payload' - 'external')
     AND NEW.payload IS NOT DISTINCT FROM (CASE WHEN OLD.payload IS NULL THEN NULL ELSE '{"erased":true}'::jsonb END)
     AND NEW.external IS NOT DISTINCT FROM (CASE WHEN OLD.external IS NULL THEN NULL ELSE '{"erased":true}'::jsonb END) THEN
    RETURN NEW;
  END IF;
  IF (SELECT bool_or(to_jsonb(OLD) -> f IS DISTINCT FROM to_jsonb(NEW) -> f) FROM unnest(fixed) f)
     OR NOT ((OLD.payload IS NOT DISTINCT FROM NEW.payload) OR NEW.payload IS NULL) THEN
    RAISE EXCEPTION 'verifications: only the verdict, once, and the clearing of payload'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.state = 'reading' AND NEW.state = 'done' THEN
    -- §3.4: an earlier VERIFIED verification, outside this row's own re-check chain.
    IF NEW.duplicate_of IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM public.verifications d
          WHERE d.id = NEW.duplicate_of AND d.org_id = NEW.org_id
            AND d.state = 'done' AND d.verdict = 'VERIFIED'
            AND coalesce(d.rechecks_of, d.id) <> coalesce(NEW.rechecks_of, NEW.id)) THEN
      RAISE EXCEPTION 'verifications: a duplicate is an earlier VERIFIED verification outside the re-check chain'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.decided_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF (OLD.state, OLD.verdict, OLD.code, OLD.failed, OLD.matched_by, OLD.decided_at, OLD.duplicate_of)
     IS DISTINCT FROM
     (NEW.state, NEW.verdict, NEW.code, NEW.failed, NEW.matched_by, NEW.decided_at, NEW.duplicate_of) THEN
    RAISE EXCEPTION 'verifications: the verdict is written once, when the state becomes done'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER verifications_0_guard BEFORE INSERT OR UPDATE OR DELETE ON "verifications"
  FOR EACH ROW EXECUTE FUNCTION verifications_guard();
--> statement-breakpoint
CREATE TRIGGER verifications_no_truncate BEFORE TRUNCATE ON "verifications"
  FOR EACH STATEMENT EXECUTE FUNCTION verifications_guard();
--> statement-breakpoint
CREATE TRIGGER verifications_same_org BEFORE INSERT OR UPDATE ON "verifications"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('agent_id:action_agents', 'api_key_id:api_keys',
    'created_by_user_id:users', 'duplicate_of:verifications', 'rechecks_of:verifications');
--> statement-breakpoint
-- An erased org's new rows (a re-check after the erasure) hold no content (§3.5: payload_gone).
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "verifications"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('tombstone', 'external', 'payload');
--> statement-breakpoint
-- erasure_apply (body of 0133) with one addition: the orgs' verifications lose their payload
-- and external, in the levyrail.erasure pass after the orgs are marked erased.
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
  -- 0104 (issue #130): the sealed WordPress credentials of the orgs' sites.
  DELETE FROM public.cms_site_secrets s WHERE s.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('cms_site_secrets_deleted', n);
  -- 0087 (f2 §6): the bot tokens of the orgs' Slack installations.
  DELETE FROM public.slack_installation_secrets s WHERE s.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('slack_installation_secrets_deleted', n);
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
  -- 0087: the installations are revoked and the workspace id goes (it names a customer).
  UPDATE public.slack_installations i
    SET team_id = public.slack_erased_team(i.id),
        revoked_at = coalesce(i.revoked_at, at),
        revoked_by_user_id = coalesce(i.revoked_by_user_id, i.installed_by_user_id)
    WHERE i.org_id = ANY (p_orgs)
      AND (i.revoked_at IS NULL OR i.team_id <> public.slack_erased_team(i.id));
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('slack_installations_closed', n);
  -- 0122 (ADR-023 §6): the orgs' anchor leaves and their salts, before their signatures.
  DELETE FROM public.receipt_anchor_leaves l WHERE l.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('receipt_anchor_leaves_deleted', n);
  -- 0151 (ADR-032 §3.9): what the orgs' verifications held of the caller's content, the payload
  -- and the caller's own ids; the hashes, verdicts and links stay.
  UPDATE public.verifications v
    SET payload = CASE WHEN v.payload IS NULL THEN NULL ELSE '{"erased":true}'::jsonb END,
        external = CASE WHEN v.external IS NULL THEN NULL ELSE '{"erased":true}'::jsonb END
    WHERE v.org_id = ANY (p_orgs)
      AND (v.payload IS DISTINCT FROM CASE WHEN v.payload IS NULL THEN NULL ELSE '{"erased":true}'::jsonb END
           OR v.external IS DISTINCT FROM CASE WHEN v.external IS NULL THEN NULL ELSE '{"erased":true}'::jsonb END);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('verifications_redacted', n);
  -- 0128 (ADR-027 §2.7): the orgs' audit export records.
  DELETE FROM public.report_export_events x WHERE x.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('report_export_events_deleted', n);
  -- 0114 (ADR-018a §2.8): the orgs' receipt signatures.
  DELETE FROM public.receipt_signatures s WHERE s.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('receipt_signatures_deleted', n);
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
CREATE FUNCTION verification_events_writer() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT public.verification_writer_is_owner('public.verification_events'::regclass) THEN
    RAISE EXCEPTION 'verification_events: written by the verification functions only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  NEW.occurred_at := clock_timestamp();
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER verification_events_0_writer BEFORE INSERT ON "verification_events"
  FOR EACH ROW EXECUTE FUNCTION verification_events_writer();
--> statement-breakpoint
CREATE TRIGGER verification_events_append_only BEFORE UPDATE OR DELETE ON "verification_events"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER verification_events_no_truncate BEFORE TRUNCATE ON "verification_events"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER verification_events_same_org BEFORE INSERT ON "verification_events"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('verification_id:verifications');
--> statement-breakpoint
-- verification_writer_is_owner stays callable by every role (it reads only the catalog), so a
-- writer that is not the owner gets the guard's own message.
REVOKE ALL ON FUNCTION verifications_guard(), verification_events_writer() FROM PUBLIC;
