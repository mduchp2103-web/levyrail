CREATE TABLE "receipt_anchor_batches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"period" date NOT NULL,
	"cut_at" timestamp with time zone NOT NULL,
	"tree_size" integer NOT NULL,
	"root" "bytea" NOT NULL,
	"built_at" timestamp with time zone DEFAULT now() NOT NULL,
	"build_job_id" uuid NOT NULL,
	CONSTRAINT "receipt_anchor_batches_period_key" UNIQUE("period"),
	CONSTRAINT "receipt_anchor_batches_tree_size" CHECK ("receipt_anchor_batches"."tree_size" BETWEEN 16 AND 1048576 AND ("receipt_anchor_batches"."tree_size" & ("receipt_anchor_batches"."tree_size" - 1)) = 0),
	CONSTRAINT "receipt_anchor_batches_root_length" CHECK (octet_length("receipt_anchor_batches"."root") = 32),
	CONSTRAINT "receipt_anchor_batches_cut" CHECK (("receipt_anchor_batches"."cut_at" AT TIME ZONE 'UTC') = date_trunc('day', "receipt_anchor_batches"."cut_at" AT TIME ZONE 'UTC') AND "receipt_anchor_batches"."period" = ("receipt_anchor_batches"."cut_at" AT TIME ZONE 'UTC')::date - 1)
);
--> statement-breakpoint
CREATE TABLE "receipt_anchor_leaves" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"signature_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"leaf_index" integer NOT NULL,
	"leaf_hash" "bytea" NOT NULL,
	"salt" "bytea" NOT NULL,
	"path" "bytea" NOT NULL,
	CONSTRAINT "receipt_anchor_leaves_signature_key" UNIQUE("signature_id"),
	CONSTRAINT "receipt_anchor_leaves_batch_index_key" UNIQUE("batch_id","leaf_index"),
	CONSTRAINT "receipt_anchor_leaves_leaf_index" CHECK ("receipt_anchor_leaves"."leaf_index" >= 0),
	CONSTRAINT "receipt_anchor_leaves_leaf_hash_length" CHECK (octet_length("receipt_anchor_leaves"."leaf_hash") = 32),
	CONSTRAINT "receipt_anchor_leaves_salt_length" CHECK (octet_length("receipt_anchor_leaves"."salt") = 32),
	CONSTRAINT "receipt_anchor_leaves_path_length" CHECK (octet_length("receipt_anchor_leaves"."path") BETWEEN 128 AND 640 AND octet_length("receipt_anchor_leaves"."path") % 32 = 0)
);
--> statement-breakpoint
ALTER TABLE "receipt_anchor_batches" ADD CONSTRAINT "receipt_anchor_batches_build_job_id_receipt_anchor_jobs_id_fk" FOREIGN KEY ("build_job_id") REFERENCES "public"."receipt_anchor_jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_anchor_leaves" ADD CONSTRAINT "receipt_anchor_leaves_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_anchor_leaves" ADD CONSTRAINT "receipt_anchor_leaves_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_anchor_leaves" ADD CONSTRAINT "receipt_anchor_leaves_batch_id_receipt_anchor_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."receipt_anchor_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "receipt_anchor_leaves_org_idx" ON "receipt_anchor_leaves" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "receipt_anchor_leaves_action_idx" ON "receipt_anchor_leaves" USING btree ("action_id");--> statement-breakpoint
ALTER TABLE "receipt_anchor_attempts" ADD CONSTRAINT "receipt_anchor_attempts_batch_id_receipt_anchor_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."receipt_anchor_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_anchor_events" ADD CONSTRAINT "receipt_anchor_events_batch_id_receipt_anchor_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."receipt_anchor_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_anchor_jobs" ADD CONSTRAINT "receipt_anchor_jobs_batch_id_receipt_anchor_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."receipt_anchor_batches"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- Hand-written from here. ADR-023 §2, §3, §6 (PR 3a-ii of §10 item 3): the daily batches and the
-- tenants' leaves, their row-level security, grants and guards, the foreign keys of 0121's tables
-- to the batches, and the erasure of the leaves. Nothing writes them yet: the owner functions come
-- in PR 3b, the worker's jobs in PR 4.
--
-- Shape (where §6 leaves it to C1):
-- * receipt_anchor_batches.build_job_id references the anchor_build job that built it.
-- * The leaf's path length is checked against its batch's tree_size by a BEFORE INSERT trigger
--   (receipt_anchor_leaves_proof), not a deferred constraint: a leaf is never updated and a batch
--   never changes, so the insert is the only time it can go wrong.
-- * The same-tenant check of a leaf: check_refs_same_org (signature and action in the leaf's
--   org), and receipt_anchor_leaves_proof (the signature exists, with the leaf's org and action).
-- * receipt_anchor_leaves_proof also refuses a signature not signed before its batch's cut_at:
--   the anchor's meaning is "existed before the cut" (§2.2), whatever the writer (PR 3b) checks.
-- * The batch_id foreign keys of receipt_anchor_attempts, receipt_anchor_events and
--   receipt_anchor_jobs (0121) are added above, now that the batches exist.
--
-- C1 choices (the ADR is silent or the conservative reading was taken):
-- * signature_id has no foreign key. PostgreSQL checks a foreign key into receipt_signatures
--   before that table's append-only TRUNCATE trigger runs, so one would change how a TRUNCATE of
--   it is refused (0114's tests). The trigger checks the signature at insert; a signature is never
--   updated, and is deleted only by erasure, which deletes its leaf first.
-- * levyrail_worker is a member of levyrail_app (0107) and inherits its SELECT on the batches and
--   on its org's leaves (under the same policy). A grant cannot be taken from one member only; the
--   worker reads leaves through its owner functions in PR 3b all the same. ADR-023 §6.1 records
--   this inherited read, as 0114 does for receipt_signatures.
-- * tree_size is 16 to 2^20 (§2.2, §2.3: at most 2^20 leaves, padded to a power of two of at
--   least 16), so a path is 4 to 20 hashes (128 to 640 bytes).
-- * "ops role" of §6 is the ops script, the tables' owner (as in 0121): levyrail_ops gets nothing.
-- * built_at is statement_timestamp() of the insert, whatever the writer passes.
-- * The batches' read policy is USING (true) for levyrail_app, as §6 says. rls-smoke (infra, C2)
--   reviews policy shapes and does not know this one yet; C2 adds it to its reviewed list.
REVOKE ALL ON receipt_anchor_batches, receipt_anchor_leaves FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "receipt_anchor_batches" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "receipt_anchor_leaves" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- The global batch: hashes and a count, read by the API and (through levyrail_app) the worker.
GRANT SELECT ON receipt_anchor_batches TO levyrail_app;
--> statement-breakpoint
CREATE POLICY receipt_anchor_batches_read ON "receipt_anchor_batches" FOR SELECT TO levyrail_app
  USING (true);
--> statement-breakpoint
-- The leaves: a tenant reads its own org's rows only.
GRANT SELECT ON receipt_anchor_leaves TO levyrail_app;
--> statement-breakpoint
CREATE POLICY receipt_anchor_leaves_read ON "receipt_anchor_leaves" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
-- receipt_anchor_guard (0121, with its check of an event's attempt) with one branch added: a leaf is deleted by erasure (levyrail.erasure
-- on, its org erased), as erasure_apply does below. Batches and leaves are owner-inserted and
-- append-only like the events.
CREATE OR REPLACE FUNCTION receipt_anchor_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o jsonb;
  n jsonb;
BEGIN
  -- Inserts, the set-once update and the erasure delete are the owner's alone, whatever grants or
  -- BYPASSRLS another role is given later.
  IF TG_OP IN ('INSERT', 'UPDATE', 'DELETE') AND current_user IS DISTINCT FROM (
       SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
        WHERE c.oid = TG_RELID) THEN
    RAISE EXCEPTION '%: written by the anchoring owner functions only', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    n := pg_catalog.to_jsonb(NEW);
    IF TG_TABLE_NAME = 'receipt_anchor_attempts'
       AND (n -> 'sent_at' <> 'null'::jsonb OR n -> 'fee_paid' <> 'null'::jsonb) THEN
      RAISE EXCEPTION 'receipt_anchor_attempts: an attempt is recorded before it is sent (sent_at and fee_paid null)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF TG_TABLE_NAME = 'receipt_anchor_events' AND n -> 'attempt_id' <> 'null'::jsonb
       AND NOT EXISTS (
         SELECT 1 FROM public.receipt_anchor_attempts a
          WHERE a.id = (n ->> 'attempt_id')::uuid
            AND a.batch_id = (n ->> 'batch_id')::uuid
            AND a.chain = n ->> 'chain'
            AND (n -> 'from_address' = 'null'::jsonb OR a.from_address = n ->> 'from_address')) THEN
      RAISE EXCEPTION 'receipt_anchor_events: the attempt is not one of the event''s batch, chain and address'
        USING ERRCODE = 'check_violation';
    END IF;
    IF TG_NARGS = 0 THEN
      RETURN NEW;
    END IF;
    RETURN pg_catalog.jsonb_populate_record(NEW,
      pg_catalog.jsonb_build_object(TG_ARGV[0], pg_catalog.statement_timestamp()));
  END IF;
  IF TG_OP = 'DELETE' AND TG_TABLE_NAME = 'receipt_anchor_leaves'
     AND pg_catalog.current_setting('levyrail.erasure', true) = 'on'
     AND EXISTS (SELECT 1 FROM public.org_content_erasures e
                  WHERE e.org_id = (pg_catalog.to_jsonb(OLD) ->> 'org_id')::uuid) THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND TG_TABLE_NAME = 'receipt_anchor_attempts' THEN
    o := pg_catalog.to_jsonb(OLD);
    n := pg_catalog.to_jsonb(NEW);
    IF (n - 'sent_at' - 'fee_paid') = (o - 'sent_at' - 'fee_paid')
       AND (o -> 'sent_at' = 'null'::jsonb OR n -> 'sent_at' = o -> 'sent_at')
       AND (o -> 'fee_paid' = 'null'::jsonb OR n -> 'fee_paid' = o -> 'fee_paid') THEN
      IF o -> 'sent_at' = 'null'::jsonb AND n -> 'sent_at' <> 'null'::jsonb THEN
        RETURN pg_catalog.jsonb_populate_record(NEW,
          pg_catalog.jsonb_build_object('sent_at', pg_catalog.statement_timestamp()));
      END IF;
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'receipt_anchor_attempts: only sent_at and fee_paid may be set, each once from null'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RAISE EXCEPTION 'table % is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_batches_0_writer BEFORE INSERT ON "receipt_anchor_batches"
  FOR EACH ROW EXECUTE FUNCTION receipt_anchor_guard('built_at');
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_leaves_0_writer BEFORE INSERT ON "receipt_anchor_leaves"
  FOR EACH ROW EXECUTE FUNCTION receipt_anchor_guard();
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_batches_append_only BEFORE UPDATE OR DELETE ON "receipt_anchor_batches"
  FOR EACH ROW EXECUTE FUNCTION receipt_anchor_guard();
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_leaves_append_only BEFORE UPDATE OR DELETE ON "receipt_anchor_leaves"
  FOR EACH ROW EXECUTE FUNCTION receipt_anchor_guard();
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_batches_no_truncate BEFORE TRUNCATE ON "receipt_anchor_batches"
  FOR EACH STATEMENT EXECUTE FUNCTION receipt_anchor_guard();
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_leaves_no_truncate BEFORE TRUNCATE ON "receipt_anchor_leaves"
  FOR EACH STATEMENT EXECUTE FUNCTION receipt_anchor_guard();
--> statement-breakpoint
-- A batch names the build job that made it.
CREATE FUNCTION receipt_anchor_batches_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.receipt_anchor_jobs j
                  WHERE j.id = NEW.build_job_id AND j.kind = 'anchor_build') THEN
    RAISE EXCEPTION 'receipt_anchor_batches: build_job_id is not an anchor_build job'
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION receipt_anchor_batches_check() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_batches_build_job BEFORE INSERT ON "receipt_anchor_batches"
  FOR EACH ROW EXECUTE FUNCTION receipt_anchor_batches_check();
--> statement-breakpoint
-- A leaf is its signature's (same action, hence same org) and fits its batch's tree: leaf_index
-- below tree_size, and the path one 32-byte hash per level, 32 × log2(tree_size) bytes. log2 of a
-- power of two is the position of its one set bit.
CREATE FUNCTION receipt_anchor_leaves_proof() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  size integer;
  cut timestamptz;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.receipt_signatures s
                  WHERE s.id = NEW.signature_id AND s.org_id = NEW.org_id
                    AND s.action_id = NEW.action_id) THEN
    RAISE EXCEPTION 'receipt_anchor_leaves: the leaf does not name its signature''s org and action'
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  SELECT b.tree_size, b.cut_at INTO size, cut FROM public.receipt_anchor_batches b
   WHERE b.id = NEW.batch_id;
  IF NOT FOUND THEN
    RETURN NEW; -- the foreign key refuses it
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.receipt_signatures s
                  WHERE s.id = NEW.signature_id AND s.signed_at < cut) THEN
    RAISE EXCEPTION 'receipt_anchor_leaves: the signature was not signed before its batch''s cut'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.leaf_index >= size THEN
    RAISE EXCEPTION 'receipt_anchor_leaves: leaf_index is not below its batch''s tree_size'
      USING ERRCODE = 'check_violation';
  END IF;
  IF pg_catalog.octet_length(NEW.path)
     <> 32 * (pg_catalog.length(pg_catalog.ltrim(size::bit(32)::text, '0')) - 1) THEN
    RAISE EXCEPTION 'receipt_anchor_leaves: path is not 32 × log2(tree_size) bytes'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION receipt_anchor_leaves_proof() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_leaves_proof BEFORE INSERT ON "receipt_anchor_leaves"
  FOR EACH ROW EXECUTE FUNCTION receipt_anchor_leaves_proof();
--> statement-breakpoint
CREATE TRIGGER receipt_anchor_leaves_same_org BEFORE INSERT ON "receipt_anchor_leaves"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('signature_id:receipt_signatures', 'action_id:actions');
--> statement-breakpoint
-- A leaf of an erased org is refused under the erasure gate (0065), like its signature.
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "receipt_anchor_leaves"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
-- erasure_apply (0114) with one addition (ADR-023 §6): the orgs' anchor leaves, and with them
-- their salts, are deleted before the orgs' receipt signatures they reference, in the same pass
-- (levyrail.erasure on, the orgs marked erased). The batches and the chain records stay.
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
