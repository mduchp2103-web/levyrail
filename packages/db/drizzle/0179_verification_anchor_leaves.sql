CREATE TABLE "anchor_leaf_slots" (
	"batch_id" uuid NOT NULL,
	"leaf_index" integer NOT NULL,
	"kind" text NOT NULL,
	CONSTRAINT "anchor_leaf_slots_pk" PRIMARY KEY("batch_id","leaf_index"),
	CONSTRAINT "anchor_leaf_slots_leaf_index" CHECK ("anchor_leaf_slots"."leaf_index" >= 0),
	CONSTRAINT "anchor_leaf_slots_kind" CHECK ("anchor_leaf_slots"."kind" IN ('receipt', 'verification'))
);
--> statement-breakpoint
CREATE TABLE "verification_anchor_leaves" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"verification_signature_id" uuid NOT NULL,
	"verification_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"leaf_index" integer NOT NULL,
	"leaf_hash" "bytea" NOT NULL,
	"salt" "bytea" NOT NULL,
	"path" "bytea" NOT NULL,
	CONSTRAINT "verification_anchor_leaves_signature_key" UNIQUE("verification_signature_id"),
	CONSTRAINT "verification_anchor_leaves_batch_index_key" UNIQUE("batch_id","leaf_index"),
	CONSTRAINT "verification_anchor_leaves_leaf_index" CHECK ("verification_anchor_leaves"."leaf_index" >= 0),
	CONSTRAINT "verification_anchor_leaves_leaf_hash_length" CHECK (octet_length("verification_anchor_leaves"."leaf_hash") = 32),
	CONSTRAINT "verification_anchor_leaves_salt_length" CHECK (octet_length("verification_anchor_leaves"."salt") = 32),
	CONSTRAINT "verification_anchor_leaves_path_length" CHECK (octet_length("verification_anchor_leaves"."path") BETWEEN 128 AND 640 AND octet_length("verification_anchor_leaves"."path") % 32 = 0)
);
--> statement-breakpoint
ALTER TABLE "anchor_leaf_slots" ADD CONSTRAINT "anchor_leaf_slots_batch_id_receipt_anchor_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."receipt_anchor_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_anchor_leaves" ADD CONSTRAINT "verification_anchor_leaves_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_anchor_leaves" ADD CONSTRAINT "verification_anchor_leaves_verification_id_verifications_id_fk" FOREIGN KEY ("verification_id") REFERENCES "public"."verifications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_anchor_leaves" ADD CONSTRAINT "verification_anchor_leaves_batch_id_receipt_anchor_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."receipt_anchor_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "verification_anchor_leaves_org_idx" ON "verification_anchor_leaves" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "verification_anchor_leaves_verification_idx" ON "verification_anchor_leaves" USING btree ("verification_id");
--> statement-breakpoint
-- Hand-written from here. ADR-023 §2.1 and §6 (amended 24/12/2026, ADR-032 §3.6), C13's design
-- note v2 §1 and §5: the leaves of verification signatures in the daily batch, and one place per
-- leaf over every leaf kind. Nothing writes a verification leaf yet: the kind-aware writer
-- (record_anchor_batch) comes in the next migration.
-- * verification_anchor_leaves: a tenant table in the form of receipt_anchor_leaves (0122): its
--   CHECKs, RLS (the app reads its org's rows), owner-only insert, a same-tenant check (signature,
--   verification and leaf in one org), the proof trigger (signed before the batch's cut, index below
--   tree_size, path of log2(tree_size) hashes), zz_erasure_guard('refuse'). Never updated or
--   truncated (reject_append_only_change); deleted only by erasure_apply, its org erased with
--   levyrail.erasure on. The signature stays (ADR-032 §3.9); the salt goes with the leaf (§6).
-- * anchor_leaf_slots(batch_id, leaf_index, kind): global, no tenant column, RLS on with no policy
--   and no grant. Every leaf row of either table takes its slot in its own insert (an AFTER trigger
--   on both leaf tables, receipt leaves included), so an index is unique over all kinds by the
--   primary key whatever the writer; the slot goes with its leaf (the same trigger on delete).
--   Rows for the existing receipt leaves are added here.
-- * kind is 'receipt' or 'verification'. 'confirmation' (ADR-023 §2.1, third source) is added by
--   the migration that adds confirmation_anchor_leaves, with its own trigger.
-- * signature ids have no foreign key, as in 0122: a trigger checks them at insert.
REVOKE ALL ON "anchor_leaf_slots", "verification_anchor_leaves" FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "anchor_leaf_slots" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "verification_anchor_leaves" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT ON "verification_anchor_leaves" TO levyrail_app;
--> statement-breakpoint
CREATE POLICY verification_anchor_leaves_read ON "verification_anchor_leaves" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
-- Insert: the table's owner only (the owner functions). Delete: the owner only, in the erasure pass
-- (levyrail.erasure on), a verification leaf of an erased org, or a slot no leaf holds any more.
CREATE FUNCTION anchor_leaf_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF current_user IS DISTINCT FROM (
       SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RAISE EXCEPTION '%: written by the anchoring owner functions only', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' AND pg_catalog.current_setting('levyrail.erasure', true) = 'on' THEN
    IF TG_TABLE_NAME = 'verification_anchor_leaves'
       AND EXISTS (SELECT 1 FROM public.org_content_erasures e
                    WHERE e.org_id = (pg_catalog.to_jsonb(OLD) ->> 'org_id')::uuid) THEN
      RETURN OLD;
    END IF;
    IF TG_TABLE_NAME = 'anchor_leaf_slots'
       AND NOT EXISTS (SELECT 1 FROM public.receipt_anchor_leaves l
                        WHERE l.batch_id = OLD.batch_id AND l.leaf_index = OLD.leaf_index)
       AND NOT EXISTS (SELECT 1 FROM public.verification_anchor_leaves l
                        WHERE l.batch_id = OLD.batch_id AND l.leaf_index = OLD.leaf_index) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'table % is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION anchor_leaf_guard() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER anchor_leaf_slots_0_writer BEFORE INSERT OR DELETE ON "anchor_leaf_slots"
  FOR EACH ROW EXECUTE FUNCTION anchor_leaf_guard();
--> statement-breakpoint
CREATE TRIGGER anchor_leaf_slots_append_only BEFORE UPDATE ON "anchor_leaf_slots"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER anchor_leaf_slots_no_truncate BEFORE TRUNCATE ON "anchor_leaf_slots"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER verification_anchor_leaves_0_writer BEFORE INSERT OR DELETE ON "verification_anchor_leaves"
  FOR EACH ROW EXECUTE FUNCTION anchor_leaf_guard();
--> statement-breakpoint
CREATE TRIGGER verification_anchor_leaves_append_only BEFORE UPDATE ON "verification_anchor_leaves"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER verification_anchor_leaves_no_truncate BEFORE TRUNCATE ON "verification_anchor_leaves"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- A leaf takes its slot when it is inserted and frees it when it is deleted (by erasure only).
CREATE FUNCTION anchor_leaf_slot() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.anchor_leaf_slots (batch_id, leaf_index, kind)
      VALUES (NEW.batch_id, NEW.leaf_index, TG_ARGV[0]);
  ELSE
    DELETE FROM public.anchor_leaf_slots s
     WHERE s.batch_id = OLD.batch_id AND s.leaf_index = OLD.leaf_index AND s.kind = TG_ARGV[0];
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION anchor_leaf_slot() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_leaves_slot AFTER INSERT OR DELETE ON "receipt_anchor_leaves"
  FOR EACH ROW EXECUTE FUNCTION anchor_leaf_slot('receipt');
--> statement-breakpoint
CREATE TRIGGER verification_anchor_leaves_slot AFTER INSERT OR DELETE ON "verification_anchor_leaves"
  FOR EACH ROW EXECUTE FUNCTION anchor_leaf_slot('verification');
--> statement-breakpoint
-- The backfill of the receipt leaves' slots needs no ON CONFLICT: the table is new and empty here.
INSERT INTO anchor_leaf_slots (batch_id, leaf_index, kind)
  SELECT l.batch_id, l.leaf_index, 'receipt' FROM receipt_anchor_leaves l ORDER BY l.batch_id, l.leaf_index;
--> statement-breakpoint
-- A verification leaf is its signature's (same org and verification), signed before its batch's
-- cut, and fits its batch's tree (receipt_anchor_leaves_proof, 0122).
CREATE FUNCTION verification_anchor_leaves_proof() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  size integer;
  cut timestamptz;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.verification_signatures s
                  WHERE s.id = NEW.verification_signature_id AND s.org_id = NEW.org_id
                    AND s.verification_id = NEW.verification_id) THEN
    RAISE EXCEPTION 'verification_anchor_leaves: the leaf does not name its signature''s org and verification'
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  SELECT b.tree_size, b.cut_at INTO size, cut FROM public.receipt_anchor_batches b
   WHERE b.id = NEW.batch_id;
  IF NOT FOUND THEN
    RETURN NEW; -- the foreign key refuses it
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.verification_signatures s
                  WHERE s.id = NEW.verification_signature_id AND s.signed_at < cut) THEN
    RAISE EXCEPTION 'verification_anchor_leaves: the signature was not signed before its batch''s cut'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.leaf_index >= size THEN
    RAISE EXCEPTION 'verification_anchor_leaves: leaf_index is not below its batch''s tree_size'
      USING ERRCODE = 'check_violation';
  END IF;
  IF pg_catalog.octet_length(NEW.path)
     <> 32 * (pg_catalog.length(pg_catalog.ltrim(size::bit(32)::text, '0')) - 1) THEN
    RAISE EXCEPTION 'verification_anchor_leaves: path is not 32 × log2(tree_size) bytes'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION verification_anchor_leaves_proof() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER verification_anchor_leaves_proof BEFORE INSERT ON "verification_anchor_leaves"
  FOR EACH ROW EXECUTE FUNCTION verification_anchor_leaves_proof();
--> statement-breakpoint
CREATE TRIGGER verification_anchor_leaves_same_org BEFORE INSERT ON "verification_anchor_leaves"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('verification_signature_id:verification_signatures',
    'verification_id:verifications');
--> statement-breakpoint
-- A leaf of an erased org is refused under the erasure gate (0065).
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "verification_anchor_leaves"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
-- erasure_apply (body of 0168, which carries 0151's) with one addition (ADR-023 §6, ADR-032 §3.9): the orgs'
-- verification leaves and their salts, in the levyrail.erasure pass; their slots go with them.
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
  -- 0179 (ADR-023 §2.1 and §6, ADR-032 §3.9): the orgs' verification leaves and their salts (and,
  -- by the leaves' own trigger, their slots); the verification signatures stay.
  DELETE FROM public.verification_anchor_leaves l WHERE l.org_id = ANY (p_orgs);
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('verification_anchor_leaves_deleted', n);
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
  -- ADR-034 §3: the clients' addresses, link tokens and payload hashes of confirmations.
  c := c || public.confirmation_erase(p_orgs);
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
