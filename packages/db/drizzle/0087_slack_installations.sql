CREATE TABLE "slack_installation_secrets" (
	"installation_id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"key_id" text NOT NULL,
	"nonce" "bytea" NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_installation_secrets_key_id" CHECK ("slack_installation_secrets"."key_id" ~ '^[a-z0-9_-]{1,32}$'),
	CONSTRAINT "slack_installation_secrets_sizes" CHECK (octet_length("slack_installation_secrets"."nonce") = 12 AND octet_length("slack_installation_secrets"."ciphertext") BETWEEN 17 AND 4112)
);
--> statement-breakpoint
CREATE TABLE "slack_installations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"team_id" text NOT NULL,
	"credential_ref" text NOT NULL,
	"installed_by_user_id" uuid NOT NULL,
	"installed_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by_user_id" uuid,
	CONSTRAINT "slack_installations_credential_ref_unique" UNIQUE("credential_ref"),
	CONSTRAINT "slack_installations_team_id" CHECK ("slack_installations"."team_id" ~ '^T[A-Z0-9]{2,20}$'),
	CONSTRAINT "slack_installations_ref" CHECK ("slack_installations"."credential_ref" = 'slack-installation/' || "slack_installations"."id"::text),
	CONSTRAINT "slack_installations_revoked" CHECK (("slack_installations"."revoked_at" IS NULL) = ("slack_installations"."revoked_by_user_id" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "slack_installation_secrets" ADD CONSTRAINT "slack_installation_secrets_installation_id_slack_installations_id_fk" FOREIGN KEY ("installation_id") REFERENCES "public"."slack_installations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_installation_secrets" ADD CONSTRAINT "slack_installation_secrets_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_installations" ADD CONSTRAINT "slack_installations_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_installations" ADD CONSTRAINT "slack_installations_installed_by_user_id_users_id_fk" FOREIGN KEY ("installed_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_installations" ADD CONSTRAINT "slack_installations_revoked_by_user_id_users_id_fk" FOREIGN KEY ("revoked_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "slack_installations_live_team_unique" ON "slack_installations" USING btree ("team_id") WHERE "slack_installations"."revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "slack_installations_live_org_unique" ON "slack_installations" USING btree ("org_id") WHERE "slack_installations"."revoked_at" IS NULL;--> statement-breakpoint
-- Hand-written from here (docs/debut/f2-chat-approval-spec.md §6; interface #278 7556917588;
-- issue #947).
-- * slack_installations: a Slack workspace an org installed the Levyrail app into. One live row
--   per org and one per team_id over all orgs. Tenants read their rows; only
--   install_slack_workspace() and revoke_slack_installation() write; the only change is the
--   revoke; a row is never deleted.
-- * slack_installation_secrets: the sealed bot token of a live installation; deleted at revoke.
--   No runtime grant: slack_installation_secret_for() is the only read.
-- * Revoking an installation also revokes the org's pending and live Slack chat identities of
--   that team: without the workspace's token nothing can be sent to them, and a press from
--   them must not decide.
-- * erasure_apply (body of 0085) deletes the tokens, revokes the installations and replaces
--   team_id by a value made from the row id.
REVOKE ALL ON "slack_installations", "slack_installation_secrets" FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON "slack_installations" TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "slack_installations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "slack_installation_secrets" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY slack_installations_read ON "slack_installations" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER slack_installations_no_truncate BEFORE TRUNCATE ON "slack_installations"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER slack_installation_secrets_same_org BEFORE INSERT OR UPDATE ON "slack_installation_secrets"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('installation_id:slack_installations');
--> statement-breakpoint
-- What team_id becomes when the account is erased: 'T' and 20 hex digits of the row id. It keeps
-- the shape of the column and names no workspace.
CREATE FUNCTION slack_erased_team(p_id uuid) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT 'T' || upper(substr(replace(p_id::text, '-', ''), 1, 20));
$$;
--> statement-breakpoint
-- Whoever writes: a new installation is live and installed by a user of its org; afterwards the
-- only change is the revoke of a live one, by a user of its org, on the database clock. The
-- erasure of the account (0068) may also replace team_id, and only by slack_erased_team().
CREATE FUNCTION guard_slack_installation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'slack_installations: a row is never deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'slack_installations: a new installation is live' USING ERRCODE = 'check_violation';
    END IF;
    IF (SELECT u.org_id FROM public.users u WHERE u.id = NEW.installed_by_user_id) IS DISTINCT FROM NEW.org_id THEN
      PERFORM public.reject_cross_org('installed_by_user_id');
    END IF;
    NEW.installed_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF current_setting('levyrail.erasure', true) = 'on' THEN
    IF EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = OLD.org_id)
       AND NEW.team_id = public.slack_erased_team(OLD.id)
       AND NEW.revoked_at IS NOT NULL
       AND (OLD.revoked_at IS NULL
            OR (NEW.revoked_at = OLD.revoked_at AND NEW.revoked_by_user_id = OLD.revoked_by_user_id))
       AND (SELECT u.org_id FROM public.users u WHERE u.id = NEW.revoked_by_user_id) IS NOT DISTINCT FROM NEW.org_id
       AND (to_jsonb(NEW) - 'team_id' - 'revoked_at' - 'revoked_by_user_id')
           = (to_jsonb(OLD) - 'team_id' - 'revoked_at' - 'revoked_by_user_id') THEN
      RETURN NEW;
    END IF;
  END IF;
  IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
     OR (to_jsonb(NEW) - 'revoked_at' - 'revoked_by_user_id')
        IS DISTINCT FROM (to_jsonb(OLD) - 'revoked_at' - 'revoked_by_user_id') THEN
    RAISE EXCEPTION 'slack_installations: the only change is the revoke of a live installation'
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
CREATE TRIGGER slack_installations_guard BEFORE INSERT OR UPDATE OR DELETE ON "slack_installations"
  FOR EACH ROW EXECUTE FUNCTION guard_slack_installation();
--> statement-breakpoint
-- Installs the workspace p_team_id for the session's org as p_actor_user, a user of that org,
-- with the bot token already sealed. One word comes back:
--   installed             the row and its secret exist.
--   org_has_installation  this org has a live installation (of this or another workspace): it
--                         is revoked first. Nothing was written.
--   team_taken            another org has a live installation of this workspace. Nothing was
--                         written, and nothing of that org is told.
CREATE FUNCTION install_slack_workspace(p_actor_user uuid, p_id uuid, p_team_id text, p_key_id text,
  p_nonce bytea, p_ciphertext bytea)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  t timestamptz;
  hit text;
BEGIN
  IF o IS NULL OR NOT EXISTS (SELECT 1 FROM public.organizations g WHERE g.id = o) THEN
    RAISE EXCEPTION 'slack installation: no organization in this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_actor_user IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_actor_user AND u.org_id = o) THEN
    RAISE EXCEPTION 'slack installation: the actor is not a user of the organization of this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF num_nulls(p_id, p_team_id, p_key_id, p_nonce, p_ciphertext) > 0 THEN
    RAISE EXCEPTION 'slack installation: id, team and the sealed token are required'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The org's own state first, so that the answer does not depend on which index speaks.
  IF EXISTS (SELECT 1 FROM public.slack_installations i WHERE i.org_id = o AND i.revoked_at IS NULL) THEN
    RETURN 'org_has_installation';
  END IF;
  BEGIN
    INSERT INTO public.slack_installations AS i (id, org_id, team_id, credential_ref, installed_by_user_id, installed_at)
      VALUES (p_id, o, p_team_id, 'slack-installation/' || p_id::text, p_actor_user, clock_timestamp())
      RETURNING i.installed_at INTO t;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS hit = CONSTRAINT_NAME;
    IF hit = 'slack_installations_live_team_unique' THEN RETURN 'team_taken'; END IF;
    IF hit = 'slack_installations_live_org_unique' THEN RETURN 'org_has_installation'; END IF;
    RAISE;
  END;
  INSERT INTO public.slack_installation_secrets (installation_id, org_id, key_id, nonce, ciphertext, created_at)
    VALUES (p_id, o, p_key_id, p_nonce, p_ciphertext, t);
  RETURN 'installed';
END
$$;
--> statement-breakpoint
-- Revokes an installation of the session's org as p_actor_user, deletes its token and revokes
-- the org's pending and live Slack identities of that workspace. A second call changes nothing
-- and answers the same row. Another org's installation is "not found".
CREATE FUNCTION revoke_slack_installation(p_actor_user uuid, p_installation uuid)
RETURNS public.slack_installations
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  r public.slack_installations%ROWTYPE;
BEGIN
  IF o IS NULL OR NOT EXISTS (SELECT 1 FROM public.organizations g WHERE g.id = o) THEN
    RAISE EXCEPTION 'slack installation: no organization in this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_actor_user IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_actor_user AND u.org_id = o) THEN
    RAISE EXCEPTION 'slack installation: the actor is not a user of the organization of this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT i.* INTO r FROM public.slack_installations i
    WHERE i.id = p_installation AND i.org_id = o FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'slack installation: not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF r.revoked_at IS NULL THEN
    UPDATE public.slack_installations i SET revoked_at = clock_timestamp(), revoked_by_user_id = p_actor_user
      WHERE i.id = r.id RETURNING i.* INTO r;
    UPDATE public.chat_identities c SET state = 'revoked', revoked_at = r.revoked_at
      WHERE c.org_id = o AND c.provider = 'slack' AND c.state IN ('pending', 'live')
        AND split_part(c.external_id, ':', 1) = r.team_id;
  END IF;
  DELETE FROM public.slack_installation_secrets s WHERE s.installation_id = r.id;
  RETURN r;
END
$$;
--> statement-breakpoint
-- The sealed bot token of the session's org's live installation (the worker's sender, inside
-- withOrg). No row: no installation, a revoked one, or no org in the session.
CREATE FUNCTION slack_installation_secret_for()
RETURNS TABLE (installation_id uuid, org_id uuid, team_id text, key_id text, nonce bytea, ciphertext bytea)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT i.id, i.org_id, i.team_id, s.key_id, s.nonce, s.ciphertext
    FROM public.slack_installations i
    JOIN public.slack_installation_secrets s ON s.installation_id = i.id AND s.org_id = i.org_id
   WHERE i.org_id = public.app_current_org_id() AND i.revoked_at IS NULL;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION slack_erased_team(uuid), guard_slack_installation(),
  install_slack_workspace(uuid, uuid, text, text, bytea, bytea),
  revoke_slack_installation(uuid, uuid), slack_installation_secret_for() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION install_slack_workspace(uuid, uuid, text, text, bytea, bytea),
  revoke_slack_installation(uuid, uuid), slack_installation_secret_for() TO levyrail_app;
--> statement-breakpoint
-- As in 0085, plus the Slack installations and their tokens.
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
