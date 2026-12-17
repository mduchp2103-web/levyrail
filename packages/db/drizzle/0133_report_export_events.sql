CREATE TABLE "report_export_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"month" text NOT NULL,
	"rows" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "report_export_events_shape" CHECK ("report_export_events"."month" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' AND "report_export_events"."rows" BETWEEN 0 AND 50000)
);
--> statement-breakpoint
ALTER TABLE "report_export_events" ADD CONSTRAINT "report_export_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report_export_events" ADD CONSTRAINT "report_export_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "report_export_events_org_idx" ON "report_export_events" USING btree ("org_id","created_at");
--> statement-breakpoint
-- Hand-written from here. ADR-027 §2.7: an audit export is recorded before its first byte leaves.
-- * One function writes the table, as a user of the session's org: record_report_export(). It
--   checks that the user is a person of exactly that org (not of its agency) with the role admin
--   or owner, holding that users row FOR SHARE until the record commits, and the table's guard
--   stamps the time from the database clock.
-- * No runtime role reads or writes the table directly; in v1 no route reads it (a view for the
--   org is a later ADR). It has row-level security with no policy, so a grant added by mistake
--   still shows no row.
-- * Append-only: no update, no truncate; a delete only under the erasure, for an erased org.
-- * erasure_apply (body of 0122) also deletes the orgs' rows, in the levyrail.erasure pass.
REVOKE ALL ON report_export_events FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "report_export_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE FUNCTION report_export_events_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF current_user IS DISTINCT FROM (
         SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
          WHERE c.oid = 'public.report_export_events'::pg_catalog.regclass) THEN
      RAISE EXCEPTION 'report_export_events: an export is recorded by record_report_export only'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.created_at := pg_catalog.clock_timestamp();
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
REVOKE ALL ON FUNCTION report_export_events_guard() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER report_export_events_0_writer BEFORE INSERT ON "report_export_events"
  FOR EACH ROW EXECUTE FUNCTION report_export_events_guard();
--> statement-breakpoint
CREATE TRIGGER report_export_events_append_only BEFORE UPDATE OR DELETE ON "report_export_events"
  FOR EACH ROW EXECUTE FUNCTION report_export_events_guard();
--> statement-breakpoint
CREATE TRIGGER report_export_events_no_truncate BEFORE TRUNCATE ON "report_export_events"
  FOR EACH STATEMENT EXECUTE FUNCTION report_export_events_guard();
--> statement-breakpoint
CREATE TRIGGER report_export_events_same_org BEFORE INSERT ON "report_export_events"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('user_id:users');
--> statement-breakpoint
-- An export of an erased org is refused under the erasure gate (0065).
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "report_export_events"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
-- The record of one export (ADR-027 §2.7, AC-X4): the org is the session's (app.org_id), never an
-- argument. Refused, each with nothing written:
--   insufficient_privilege  no org in the session, or p_user is not a user of exactly that org
--                           with a person and the role admin or owner;
--   check_violation         p_month is not YYYY-MM, or p_rows is not 0 to 50 000.
-- It returns the row's id and the database's time of the record.
CREATE FUNCTION record_report_export(p_user uuid, p_month text, p_rows integer)
RETURNS TABLE (id uuid, created_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  o uuid := public.app_current_org_id();
  r public.report_export_events%ROWTYPE;
  actor_role text;
BEGIN
  IF o IS NOT NULL AND p_user IS NOT NULL THEN
    -- The org's erasure gate before the users row, the lock order of check_admin_actor (0111).
    -- The row is taken FOR SHARE, so a demotion that commits first is seen, and a later one
    -- waits for this record.
    PERFORM public.erasure_pass(o);
    SELECT u.role INTO actor_role FROM public.users u
     WHERE u.id = p_user AND u.org_id = o AND u.person_id IS NOT NULL
     FOR SHARE;
  END IF;
  IF actor_role IS NULL OR actor_role NOT IN ('admin', 'owner') THEN
    RAISE EXCEPTION 'record_report_export: the user is not an admin or owner of the organization of this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_month IS NULL OR p_month !~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
     OR p_rows IS NULL OR p_rows NOT BETWEEN 0 AND 50000 THEN
    RAISE EXCEPTION 'record_report_export: a month YYYY-MM and 0 to 50000 rows'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO public.report_export_events AS x (id, org_id, user_id, month, rows, created_at)
    VALUES (gen_random_uuid(), o, p_user, p_month, p_rows, clock_timestamp())
    RETURNING x.* INTO r;
  id := r.id;
  created_at := r.created_at;
  RETURN NEXT;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION record_report_export(uuid, text, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION record_report_export(uuid, text, integer) TO levyrail_app;
--> statement-breakpoint
-- erasure_apply (0122) with one addition (ADR-027 §2.7): the orgs' report_export_events, in the
-- levyrail.erasure pass after the orgs are marked erased, so the guard above lets exactly them go.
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
