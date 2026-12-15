CREATE TABLE "receipt_signatures" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"receipt_version" integer NOT NULL,
	"kid" text NOT NULL,
	"payload" "bytea" NOT NULL,
	"payload_sha256" "bytea" NOT NULL,
	"signature" "bytea" NOT NULL,
	"basis_event_seq" integer NOT NULL,
	"basis_report_count" integer NOT NULL,
	"signed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "receipt_signatures_version_kid_key" UNIQUE("action_id","receipt_version","kid"),
	CONSTRAINT "receipt_signatures_version_positive" CHECK ("receipt_signatures"."receipt_version" >= 1),
	CONSTRAINT "receipt_signatures_payload_size" CHECK (octet_length("receipt_signatures"."payload") BETWEEN 2 AND 16384),
	CONSTRAINT "receipt_signatures_payload_sha256" CHECK ("receipt_signatures"."payload_sha256" = sha256("receipt_signatures"."payload")),
	CONSTRAINT "receipt_signatures_signature_length" CHECK (octet_length("receipt_signatures"."signature") = 64),
	CONSTRAINT "receipt_signatures_basis" CHECK ("receipt_signatures"."basis_event_seq" >= 0 AND "receipt_signatures"."basis_report_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "receipt_signing_keys" (
	"kid" text PRIMARY KEY NOT NULL,
	"alg" text NOT NULL,
	"crv" text NOT NULL,
	"public_key" "bytea" NOT NULL,
	"issuer" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"activated_at" timestamp with time zone NOT NULL,
	"retired_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoke_reason" text,
	CONSTRAINT "receipt_signing_keys_alg" CHECK ("receipt_signing_keys"."alg" = 'EdDSA'),
	CONSTRAINT "receipt_signing_keys_crv" CHECK ("receipt_signing_keys"."crv" = 'Ed25519'),
	CONSTRAINT "receipt_signing_keys_public_key_length" CHECK (octet_length("receipt_signing_keys"."public_key") = 32),
	CONSTRAINT "receipt_signing_keys_kid" CHECK ("receipt_signing_keys"."kid" ~ '^lr-[0-9]{4}(0[1-9]|1[0-2])-[0-9a-f]{8}$' AND substr("receipt_signing_keys"."kid", 11) = left(encode(sha256("receipt_signing_keys"."public_key"), 'hex'), 8)),
	CONSTRAINT "receipt_signing_keys_issuer" CHECK ("receipt_signing_keys"."issuer" ~ '^https://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?$' OR "receipt_signing_keys"."issuer" ~ '^http://(localhost|127\.0\.0\.1)(:[0-9]{1,5})?$'),
	CONSTRAINT "receipt_signing_keys_revoke_reason" CHECK (("receipt_signing_keys"."revoked_at" IS NULL) = ("receipt_signing_keys"."revoke_reason" IS NULL) AND ("receipt_signing_keys"."revoke_reason" IS NULL OR "receipt_signing_keys"."revoke_reason" IN ('compromised', 'lost', 'other')))
);
--> statement-breakpoint
ALTER TABLE "receipt_signatures" ADD CONSTRAINT "receipt_signatures_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_signatures" ADD CONSTRAINT "receipt_signatures_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_signatures" ADD CONSTRAINT "receipt_signatures_kid_receipt_signing_keys_kid_fk" FOREIGN KEY ("kid") REFERENCES "public"."receipt_signing_keys"("kid") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "receipt_signatures_org_idx" ON "receipt_signatures" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "receipt_signatures_kid_idx" ON "receipt_signatures" USING btree ("kid");--> statement-breakpoint
CREATE INDEX "receipt_signing_keys_issuer_idx" ON "receipt_signing_keys" USING btree ("issuer");--> statement-breakpoint
-- Hand-written from here. ADR-018a §2.3–§2.4, §2.8 (PR 1 of §5): the public keys that sign
-- receipts and the table of signatures. Nothing signs yet: the writer record_receipt_signature,
-- the job kinds and the enqueue trigger come in the next migration, the worker's signer after it.
--
-- receipt_signing_keys is a global reference table like price_versions (amended ADR-018a §2.3):
-- no row-level security, SELECT for levyrail_app (and levyrail_worker, which inherits it), no
-- write grant to any runtime role. levyrail_auth and levyrail_ops hold no table privilege at all.
REVOKE ALL ON receipt_signing_keys FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON receipt_signing_keys TO levyrail_app;
--> statement-breakpoint
-- A new key: created now; signs from activated_at, at least 24 hours later so that verifiers that
-- cache the JWKS see it first (§2.6), except for the first key of an issuer and a key added when
-- every other key of its issuer is revoked (§2.7). Enforced on the row, so a direct insert by the
-- owner obeys it too. One issuer's adds are serialised (the exceptions read its other keys).
CREATE FUNCTION receipt_signing_keys_new() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  -- The lock serialises the adds of one issuer only if the check below reads after it: under
  -- REPEATABLE READ or SERIALIZABLE its snapshot could predate another add's commit.
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'receipt_signing_keys: a key is added under READ COMMITTED'
      USING ERRCODE = 'invalid_transaction_state';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('receipt_signing_keys:' || NEW.issuer, 0));
  NEW.created_at := pg_catalog.statement_timestamp();
  IF NEW.retired_at IS NOT NULL OR NEW.revoked_at IS NOT NULL OR NEW.revoke_reason IS NOT NULL THEN
    RAISE EXCEPTION 'receipt_signing_keys: a new key is neither retired nor revoked'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.activated_at < NEW.created_at THEN
    RAISE EXCEPTION 'receipt_signing_keys: a key cannot be active before it is added'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.activated_at < NEW.created_at + interval '24 hours'
     AND EXISTS (SELECT 1 FROM public.receipt_signing_keys k
                  WHERE k.issuer = NEW.issuer AND k.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'receipt_signing_keys: a key of an issuer with a usable key activates at least 24 hours after it is added'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION receipt_signing_keys_new() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER receipt_signing_keys_new BEFORE INSERT ON "receipt_signing_keys"
  FOR EACH ROW EXECUTE FUNCTION receipt_signing_keys_new();
--> statement-breakpoint
-- Append-only: no delete or truncate; an update may only set retired_at, or revoked_at with its
-- reason, from null. Nothing is ever cleared or changed back. A time that is set is the time of
-- the write, whatever the statement says: no key is retired or revoked in the past or the future.
CREATE FUNCTION receipt_signing_keys_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND (pg_catalog.to_jsonb(NEW) - 'retired_at' - 'revoked_at' - 'revoke_reason')
         = (pg_catalog.to_jsonb(OLD) - 'retired_at' - 'revoked_at' - 'revoke_reason')
     AND (OLD.retired_at IS NULL OR NEW.retired_at IS NOT DISTINCT FROM OLD.retired_at)
     AND (OLD.revoked_at IS NULL
          OR (NEW.revoked_at IS NOT DISTINCT FROM OLD.revoked_at
              AND NEW.revoke_reason IS NOT DISTINCT FROM OLD.revoke_reason)) THEN
    IF OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL THEN
      NEW.retired_at := pg_catalog.statement_timestamp();
    END IF;
    IF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN
      NEW.revoked_at := pg_catalog.statement_timestamp();
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'receipt_signing_keys: only retired_at and revoked_at (with its reason) may be set, once; % is not allowed', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION receipt_signing_keys_guard() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER receipt_signing_keys_guard BEFORE UPDATE OR DELETE ON "receipt_signing_keys"
  FOR EACH ROW EXECUTE FUNCTION receipt_signing_keys_guard();
--> statement-breakpoint
CREATE TRIGGER receipt_signing_keys_no_truncate BEFORE TRUNCATE ON "receipt_signing_keys"
  FOR EACH STATEMENT EXECUTE FUNCTION receipt_signing_keys_guard();
--> statement-breakpoint
-- The three ways to write a key, run by the ops script as the table owner; no runtime role may
-- execute them. activated_at defaults to now (allowed only under the exceptions above).
CREATE FUNCTION add_receipt_signing_key(p_kid text, p_public_key bytea, p_issuer text,
  p_activated_at timestamptz DEFAULT NULL)
RETURNS receipt_signing_keys
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  k public.receipt_signing_keys%ROWTYPE;
BEGIN
  INSERT INTO public.receipt_signing_keys (kid, alg, crv, public_key, issuer, activated_at)
    VALUES (p_kid, 'EdDSA', 'Ed25519', p_public_key, p_issuer,
            coalesce(p_activated_at, pg_catalog.statement_timestamp()))
    RETURNING * INTO k;
  RETURN k;
END
$$;
--> statement-breakpoint
-- Set once: retiring a retired key, or revoking a revoked one, changes nothing (the first time and
-- reason stay) and returns the row. An unknown kid is an error.
CREATE FUNCTION retire_receipt_signing_key(p_kid text)
RETURNS receipt_signing_keys
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  k public.receipt_signing_keys%ROWTYPE;
BEGIN
  UPDATE public.receipt_signing_keys s SET retired_at = pg_catalog.statement_timestamp()
   WHERE s.kid = p_kid AND s.retired_at IS NULL;
  SELECT * INTO k FROM public.receipt_signing_keys s WHERE s.kid = p_kid;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'receipt_signing_keys: unknown kid' USING ERRCODE = 'no_data_found';
  END IF;
  RETURN k;
END
$$;
--> statement-breakpoint
CREATE FUNCTION revoke_receipt_signing_key(p_kid text, p_reason text)
RETURNS receipt_signing_keys
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  k public.receipt_signing_keys%ROWTYPE;
BEGIN
  UPDATE public.receipt_signing_keys s
     SET revoked_at = pg_catalog.statement_timestamp(), revoke_reason = p_reason
   WHERE s.kid = p_kid AND s.revoked_at IS NULL;
  SELECT * INTO k FROM public.receipt_signing_keys s WHERE s.kid = p_kid;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'receipt_signing_keys: unknown kid' USING ERRCODE = 'no_data_found';
  END IF;
  RETURN k;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION add_receipt_signing_key(text, bytea, text, timestamptz),
  retire_receipt_signing_key(text), revoke_receipt_signing_key(text, text) FROM PUBLIC;
--> statement-breakpoint
-- receipt_signatures: a tenant table. The app reads its org's rows; no runtime role writes.
REVOKE ALL ON receipt_signatures FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON receipt_signatures TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "receipt_signatures" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY receipt_signatures_read ON "receipt_signatures" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER receipt_signatures_same_org BEFORE INSERT ON "receipt_signatures"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('action_id:actions');
--> statement-breakpoint
-- A signature of an erased org is refused under the erasure gate (0065), like every content row.
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "receipt_signatures"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
-- Only the table's owner inserts (the pattern of 0107): the writer record_receipt_signature (next
-- migration) is an owner function; signed_at is set here. Append-only: no update or truncate; a
-- delete only by erasure (levyrail.erasure on, the row's org erased), as erasure_apply does below.
CREATE FUNCTION receipt_signatures_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF current_user IS DISTINCT FROM (
         SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
          WHERE c.oid = 'public.receipt_signatures'::pg_catalog.regclass) THEN
      RAISE EXCEPTION 'receipt_signatures: a signature is written by record_receipt_signature only'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- signed_at is the time of the write (§2.4), never a value the writer passes.
    NEW.signed_at := pg_catalog.statement_timestamp();
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' AND pg_catalog.current_setting('levyrail.erasure', true) = 'on'
     AND EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = OLD.org_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'table % is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION receipt_signatures_guard() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER receipt_signatures_0_writer BEFORE INSERT ON "receipt_signatures"
  FOR EACH ROW EXECUTE FUNCTION receipt_signatures_guard();
--> statement-breakpoint
CREATE TRIGGER receipt_signatures_append_only BEFORE UPDATE OR DELETE ON "receipt_signatures"
  FOR EACH ROW EXECUTE FUNCTION receipt_signatures_guard();
--> statement-breakpoint
CREATE TRIGGER receipt_signatures_no_truncate BEFORE TRUNCATE ON "receipt_signatures"
  FOR EACH STATEMENT EXECUTE FUNCTION receipt_signatures_guard();
--> statement-breakpoint
-- erasure_apply (0104) with one addition (ADR-018a §2.8): the orgs' receipt signatures are
-- deleted (their payload holds the target host and check times), after the orgs are marked
-- erased and with levyrail.erasure on, so the guard above lets exactly these rows go.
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
