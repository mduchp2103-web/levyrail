-- ADR-017a §2.7a: erasing a person who is a member of someone else's organization. Forward-only.
-- * erasure_requests.scope: what a request covered. org_ids holds the own orgs only, and is empty
--   exactly when no content was erased (joined_only). Earlier rows are own_only.
-- * erasure_orgs: the person's orgs. Own: the account the person holds, with its clients, and the orgs
--   of an earlier erasure of the person. Joined: every other org where the person has a user.
-- * erasure_roots: the ones to lock of the own orgs: the account (that locks its clients) and the
--   clients where the person has a user, as before.
-- * erasure_refusal: the refusals that need no lock, so that they are known before anything is locked.
-- * erasure_apply_joined: what is deleted, revoked or renamed in the joined orgs; nothing else is.
-- * erase_account, erasure_apply and reject_append_only_change are their latest text with the changes
--   named in them. All of these run as the owner; no runtime role is granted any.
ALTER TABLE "erasure_requests" ADD COLUMN "scope" text DEFAULT 'own_only' NOT NULL;
--> statement-breakpoint
ALTER TABLE "erasure_requests" DROP CONSTRAINT "erasure_requests_org_ids";
--> statement-breakpoint
ALTER TABLE "erasure_requests" ADD CONSTRAINT "erasure_requests_scope_known" CHECK ("erasure_requests"."scope" IN ('own_only', 'own_and_joined', 'joined_only'));
--> statement-breakpoint
ALTER TABLE "erasure_requests" ADD CONSTRAINT "erasure_requests_org_ids" CHECK ((cardinality("erasure_requests"."org_ids") = 0) = ("erasure_requests"."scope" = 'joined_only'));
--> statement-breakpoint
CREATE FUNCTION erasure_orgs(p_person_id uuid)
RETURNS TABLE (org_id uuid, scope text, holder_known boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  WITH own AS (
         SELECT g.id FROM public.organizations g
           LEFT JOIN public.organizations a ON a.id = g.parent_org_id
          WHERE g.holder_person_id = p_person_id OR a.holder_person_id = p_person_id
         UNION
         SELECT x FROM public.erasure_requests q, unnest(q.org_ids) AS x WHERE q.person_id = p_person_id),
       joined AS (
         SELECT DISTINCT u.org_id AS id FROM public.users u
          WHERE u.person_id = p_person_id AND u.org_id NOT IN (SELECT o.id FROM own o))
  SELECT o.id, 'own', true FROM own o
  UNION ALL
  SELECT j.id, 'joined', coalesce(a.holder_person_id, g.holder_person_id) IS NOT NULL
    FROM joined j JOIN public.organizations g ON g.id = j.id
    LEFT JOIN public.organizations a ON a.id = g.parent_org_id
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION erasure_roots(p_person_id uuid)
RETURNS TABLE (org_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT s.org_id FROM public.erasure_orgs(p_person_id) s JOIN public.organizations g ON g.id = s.org_id
   WHERE s.scope = 'own'
     AND (g.parent_org_id IS NULL OR EXISTS (SELECT 1 FROM public.users u WHERE u.org_id = g.id AND u.person_id = p_person_id))
   ORDER BY s.org_id
$$;
--> statement-breakpoint
-- The refusal that stands for this person, or NULL. An erased person is no member: a user whose
-- person has deleted_at neither shares an account nor counts as an owner. A user with no person
-- (a seeded robot) is no member either (ADR-017a §2.1).
CREATE FUNCTION erasure_refusal(p_person_id uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  WITH orgs AS (SELECT * FROM public.erasure_orgs(p_person_id)),
       member AS (
         SELECT u.org_id, u.role, u.person_id FROM public.users u JOIN public.people p ON p.id = u.person_id
          WHERE u.org_id IN (SELECT o.org_id FROM orgs o) AND p.deleted_at IS NULL)
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM orgs o WHERE o.scope = 'joined' AND NOT o.holder_known) THEN 'refused_no_holder'
    WHEN EXISTS (SELECT 1 FROM orgs o JOIN member m ON m.org_id = o.org_id
                  WHERE o.scope = 'own' AND m.person_id <> p_person_id) THEN 'refused_shared_account'
    WHEN EXISTS (SELECT 1 FROM orgs o WHERE o.scope = 'joined'
                    AND EXISTS (SELECT 1 FROM member m WHERE m.org_id = o.org_id AND m.role = 'owner' AND m.person_id = p_person_id)
                    AND NOT EXISTS (SELECT 1 FROM member m WHERE m.org_id = o.org_id AND m.role = 'owner' AND m.person_id <> p_person_id))
      THEN 'refused_last_owner'
  END
$$;
--> statement-breakpoint
-- The table of §2.7a, for each joined org; the caller holds the locks. Classes are
-- joined:<org id>:<class>. Rows are locked in the order of a chat press (the identity, the prompt,
-- then the deliveries), then deleted in the order of their foreign keys.
CREATE FUNCTION erasure_apply_joined(p_person uuid, p_orgs uuid[]) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  at timestamptz := clock_timestamp();
  was_org text := current_setting('app.org_id', true);
  mail text;
  o uuid;
  k uuid;
  n bigint;
  c jsonb := '{}'::jsonb;
  t text;
  mine uuid[];
  ids uuid[];
  prompts uuid[];
  before jsonb;
BEGIN
  SELECT lower(p.email) INTO STRICT mail FROM public.people p WHERE p.id = p_person;
  FOREACH o IN ARRAY p_orgs LOOP
    PERFORM set_config('app.org_id', o::text, true);
    t := 'joined:' || o::text || ':';
    SELECT coalesce(array_agg(u.id ORDER BY u.created_at, u.id), '{}') INTO mine
      FROM public.users u WHERE u.org_id = o AND u.person_id = p_person;

    n := 0;
    FOR k IN SELECT a.id FROM public.api_keys a
              WHERE a.org_id = o AND a.revoked_at IS NULL
                AND (a.user_id = ANY (mine) OR (a.agent_id IS NOT NULL AND a.created_by_user_id = ANY (mine)))
              ORDER BY a.id LOOP
      IF public.revoke_api_key(k, at) = 'revoked' THEN
        n := n + 1;
      END IF;
    END LOOP;
    c := c || jsonb_build_object(t || 'api_keys_revoked', n);

    DELETE FROM public.oauth_flows f WHERE f.org_id = o AND f.user_id = ANY (mine);
    GET DIAGNOSTICS n = ROW_COUNT;
    c := c || jsonb_build_object(t || 'oauth_flows_deleted', n);
    DELETE FROM public.sessions s WHERE s.org_id = o AND s.user_id = ANY (mine);
    GET DIAGNOSTICS n = ROW_COUNT;
    c := c || jsonb_build_object(t || 'sessions_deleted', n);
    DELETE FROM public.chat_link_codes l WHERE l.org_id = o AND l.user_id = ANY (mine) AND l.used_at IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT;
    c := c || jsonb_build_object(t || 'chat_link_codes_deleted', n);
    DELETE FROM public.email_checks e WHERE e.org_id = o AND e.user_id = ANY (mine);
    GET DIAGNOSTICS n = ROW_COUNT;
    c := c || jsonb_build_object(t || 'email_checks_deleted', n);

    SELECT coalesce(array_agg(x.id), '{}') INTO ids FROM (
      SELECT i.id FROM public.chat_identities i WHERE i.org_id = o AND i.user_id = ANY (mine) ORDER BY i.id FOR UPDATE) x;
    SELECT coalesce(array_agg(x.id), '{}') INTO prompts FROM (
      SELECT p.id FROM public.approval_prompts p WHERE p.org_id = o AND p.identity_id = ANY (ids) ORDER BY p.id FOR UPDATE) x;
    DELETE FROM public.chat_deliveries d
      WHERE d.org_id = o
        AND (d.prompt_id = ANY (prompts) OR (d.channel = 'email' AND d.destination = mail)
             OR EXISTS (SELECT 1 FROM public.chat_identities i
                         WHERE i.id = ANY (ids) AND i.provider = d.channel AND i.destination = d.destination));
    GET DIAGNOSTICS n = ROW_COUNT;
    c := c || jsonb_build_object(t || 'chat_deliveries_deleted', n);
    DELETE FROM public.approval_prompts p WHERE p.id = ANY (prompts);
    GET DIAGNOSTICS n = ROW_COUNT;
    c := c || jsonb_build_object(t || 'approval_prompts_deleted', n);

    -- One settings write at a time per org, as set_notification_settings; the event holds ids only.
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('notification_settings:' || o::text, 0));
    before := public.notification_settings_snapshot(o);
    DELETE FROM public.notification_destinations d
      WHERE d.org_id = o
        AND ((d.channel = 'email' AND d.destination = mail)
             OR EXISTS (SELECT 1 FROM public.chat_identities i
                         WHERE i.id = ANY (ids) AND i.provider = d.channel AND i.destination = d.destination));
    GET DIAGNOSTICS n = ROW_COUNT;
    c := c || jsonb_build_object(t || 'notification_destinations_deleted', n);
    IF n > 0 THEN
      INSERT INTO public.notification_settings_events (id, org_id, actor_user_id, before, after)
        VALUES (gen_random_uuid(), o, mine[1], before, public.notification_settings_snapshot(o));
    END IF;
    DELETE FROM public.chat_identities i WHERE i.id = ANY (ids);
    GET DIAGNOSTICS n = ROW_COUNT;
    c := c || jsonb_build_object(t || 'chat_identities_deleted', n);

    PERFORM set_config('levyrail.erasure_person', p_person::text, true);
    PERFORM set_config('levyrail.erasure', 'on', true);
    UPDATE public.users u SET display_name = 'Erased account'
      WHERE u.id = ANY (mine) AND u.display_name <> 'Erased account';
    GET DIAGNOSTICS n = ROW_COUNT;
    c := c || jsonb_build_object(t || 'users', n);
    PERFORM set_config('levyrail.erasure', 'off', true);
    PERFORM set_config('levyrail.erasure_person', '', true);
  END LOOP;
  PERFORM set_config('app.org_id', coalesce(was_org, ''), true);
  RETURN c;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION erasure_orgs(uuid), erasure_refusal(uuid), erasure_apply_joined(uuid, uuid[]) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION reject_append_only_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_LEVEL = 'ROW' AND TG_OP = 'UPDATE' THEN
    IF current_setting('levyrail.erasure', true) = 'on' THEN
      IF public.erasure_change_ok(TG_TABLE_NAME::text, to_jsonb(OLD), to_jsonb(NEW)) THEN
        RETURN NEW;
      END IF;
      -- ADR-017a §2.7a: the name of the person being erased, in an org that is not erased. Only the
      -- table's owner, only this column, only this value, only that person (set by the erasure).
      IF TG_TABLE_SCHEMA = 'public' AND TG_TABLE_NAME = 'users'
         AND current_user = (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
        IF to_jsonb(OLD) ->> 'person_id' = nullif(current_setting('levyrail.erasure_person', true), '')
           AND to_jsonb(NEW) ->> 'display_name' = 'Erased account'
           AND (to_jsonb(NEW) - 'display_name') = (to_jsonb(OLD) - 'display_name') THEN
          RETURN NEW;
        END IF;
      END IF;
    END IF;
    -- Nested, and read through jsonb: other tables have no `role` column.
    IF TG_TABLE_SCHEMA = 'public' AND TG_TABLE_NAME = 'users' THEN
      IF (to_jsonb(NEW) - 'role') = (to_jsonb(OLD) - 'role')
         AND (to_jsonb(NEW) -> 'role') IS DISTINCT FROM (to_jsonb(OLD) -> 'role') THEN
        RETURN NEW;
      END IF;
    END IF;
  END IF;
  -- ADR-010 §2.11 point 4: the evidence keys of an erased org go, and only by its erasure.
  IF TG_LEVEL = 'ROW' AND TG_OP = 'DELETE' AND TG_TABLE_SCHEMA = 'public'
     AND TG_TABLE_NAME = 'connector_evidence_keys' AND current_setting('levyrail.erasure', true) = 'on' THEN
    IF EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = OLD.org_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'table % is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION erasure_apply(p_person uuid, p_orgs uuid[], p_by text, p_reason text, p_counts jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  at timestamptz := clock_timestamp();
  was_org text := current_setting('app.org_id', true);
  mail text;
  mail_sha text;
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
  -- A second pass: the address is a tombstone, its hash is that of the first request.
  SELECT q.email_sha256 INTO mail_sha FROM public.erasure_requests q
    WHERE q.person_id = p_person ORDER BY q.created_at, q.id LIMIT 1;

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
  INSERT INTO public.erasure_requests (id, person_id, org_ids, scope, email_sha256, requested_by, reason, counts)
    VALUES (req, p_person, p_orgs,
      CASE WHEN cardinality(p_orgs) = 0 THEN 'joined_only'
           WHEN EXISTS (SELECT 1 FROM public.erasure_orgs(p_person) s WHERE s.scope = 'joined' AND s.org_id <> ALL (p_orgs))
           THEN 'own_and_joined' ELSE 'own_only' END,
      coalesce(mail_sha, encode(sha256(convert_to(mail, 'UTF8')), 'hex')), p_by, p_reason,
      -- ADR-017a §2.7a: numbers only, so the id of a joined org is taken out of its classes.
      (SELECT coalesce(jsonb_object_agg(s.class, s.rows), '{}'::jsonb)
         FROM (SELECT regexp_replace(e.key, '^joined:[0-9a-f-]{36}:', 'joined:') AS class, sum(e.value::bigint) AS rows
                 FROM jsonb_each_text(p_counts) AS e GROUP BY 1) s));
  INSERT INTO public.org_content_erasures (org_id, erased_at, erasure_request_id)
    SELECT x, at, req FROM unnest(p_orgs) AS x
     WHERE NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = x) ORDER BY x;
  -- 0206 (R6PD-2): the caller's keys in the tables with their own guards, before the catalog
  -- (it takes the stored keys that look like a tombstone first, workflows' too).
  FOR r IN SELECT t.tbl, sum(t.rows)::bigint AS rows
             FROM unnest(p_orgs) AS x, LATERAL public.erasure_redact_keys(x) AS t GROUP BY t.tbl ORDER BY t.tbl LOOP
    c := c || jsonb_build_object('keys:' || r.tbl, r.rows);
  END LOOP;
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
    WHERE p.id = p_person AND p.deleted_at IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('people', n);
  UPDATE public.organizations g SET name = 'Erased account'
    WHERE g.id = ANY (p_orgs) AND (mail_sha IS NULL OR g.name <> 'Erased account');
  GET DIAGNOSTICS n = ROW_COUNT;
  c := c || jsonb_build_object('organizations', n);
  RETURN c;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION erase_account(p_person_id uuid, p_requested_by text, p_reason text, p_dry_run boolean DEFAULT true)
RETURNS TABLE (class text, rows bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  orgs uuid[];
  joined uuid[];
  refusal text;
  o uuid;
  gone timestamptz;
  counts jsonb;
  theirs jsonb;
  again jsonb;
  first jsonb;
BEGIN
  IF NOT public.kill_switch_note_ok(p_requested_by, 200) OR NOT public.kill_switch_note_ok(p_reason, 200) THEN
    RAISE EXCEPTION 'erase_account: requested_by and reason are required (1 to 200 characters, not blank, no API key or long token)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'erase_account: under READ COMMITTED only' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_person_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.people p WHERE p.id = p_person_id) THEN
    RAISE EXCEPTION 'erase_account: no_such_person' USING ERRCODE = 'no_data_found';
  END IF;
  -- ADR-017a §2.7a: the person's own orgs are erased; in a joined org only what is theirs changes.
  SELECT coalesce(array_agg(s.org_id ORDER BY s.org_id) FILTER (WHERE s.scope = 'own'), '{}'),
         coalesce(array_agg(s.org_id ORDER BY s.org_id) FILTER (WHERE s.scope = 'joined'), '{}')
    INTO orgs, joined FROM public.erasure_orgs(p_person_id) s;
  -- An erasure asked for again keeps its own checks (below).
  refusal := (SELECT public.erasure_refusal(p.id) FROM public.people p WHERE p.id = p_person_id AND p.deleted_at IS NULL);
  IF refusal IS NOT NULL THEN
    RAISE EXCEPTION 'erase_account: %', refusal USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  -- One pass in id order: the gate of an own org is kept, that of a joined org is passed.
  FOR o IN SELECT x FROM unnest(orgs || joined) AS x ORDER BY x LOOP
    IF o = ANY (orgs) THEN
      PERFORM public.erasure_lock(o);
    ELSE
      PERFORM public.erasure_pass(o);
    END IF;
  END LOOP;
  PERFORM 1 FROM public.people p WHERE p.id = p_person_id FOR NO KEY UPDATE;
  PERFORM 1 FROM public.organizations g WHERE g.id = ANY (orgs || joined) ORDER BY g.id FOR NO KEY UPDATE;
  PERFORM 1 FROM public.kill_switch_locks l
    WHERE l.scope_key IN (SELECT 'org:' || x::text FROM unnest(orgs) AS x) ORDER BY l.scope_key FOR SHARE;

  -- Everything below reads after the locks.
  SELECT p.deleted_at INTO gone FROM public.people p WHERE p.id = p_person_id;
  IF gone IS NOT NULL THEN
    -- Asked for again: clean the marked orgs of that erasure of what came after it. A legal hold that
    -- came since is refused, as at the first run.
    SELECT q.counts INTO first FROM public.erasure_requests q WHERE q.person_id = p_person_id
      ORDER BY q.created_at, q.id LIMIT 1;
    SELECT coalesce(array_agg(x ORDER BY x), '{}') INTO orgs FROM unnest(orgs) AS x
      WHERE EXISTS (SELECT 1 FROM public.org_content_erasures m WHERE m.org_id = x)
        AND EXISTS (SELECT 1 FROM public.erasure_requests q WHERE q.person_id = p_person_id AND x = ANY (q.org_ids));
    IF EXISTS (SELECT 1 FROM public.legal_holds h
                WHERE h.org_id = ANY (orgs) AND h.held_from <= clock_timestamp()
                  AND (h.held_until IS NULL OR h.held_until > clock_timestamp())) THEN
      RAISE EXCEPTION 'erase_account: refused_legal_hold' USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
    BEGIN
      theirs := public.erasure_apply_joined(p_person_id, joined);
      counts := theirs || public.erasure_apply(p_person_id, orgs, p_requested_by, p_reason, '{}'::jsonb);
      RAISE EXCEPTION 'erase_account: counted' USING ERRCODE = 'LRE02';
    EXCEPTION WHEN SQLSTATE 'LRE02' THEN
      NULL;
    END;
    SELECT coalesce(jsonb_object_agg(c.key, c.value), '{}'::jsonb) INTO counts
      FROM jsonb_each(counts) AS c WHERE c.value::text <> '0';
    IF counts <> '{}'::jsonb AND NOT p_dry_run THEN
      theirs := public.erasure_apply_joined(p_person_id, joined);
      SELECT coalesce(jsonb_object_agg(c.key, c.value), '{}'::jsonb) INTO again
        FROM jsonb_each(theirs || public.erasure_apply(p_person_id, orgs, p_requested_by, p_reason, counts)) AS c
        WHERE c.value::text <> '0';
      IF again IS DISTINCT FROM counts THEN
        RAISE EXCEPTION 'erase_account: the counted and the real pass differ' USING ERRCODE = 'internal_error';
      END IF;
    END IF;
    RETURN QUERY SELECT e.key, e.value::bigint FROM jsonb_each_text(first) AS e
      UNION ALL SELECT 'again:' || e.key, e.value::bigint FROM jsonb_each_text(counts) AS e
      ORDER BY 1;
    RETURN;
  END IF;
  -- The same questions again, now under the locks; and the orgs must still be the ones locked.
  refusal := public.erasure_refusal(p_person_id);
  IF refusal IS NOT NULL THEN
    RAISE EXCEPTION 'erase_account: %', refusal USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF EXISTS (
       (SELECT s.org_id, s.scope FROM public.erasure_orgs(p_person_id) s
        EXCEPT (SELECT x, 'own' FROM unnest(orgs) AS x UNION ALL SELECT x, 'joined' FROM unnest(joined) AS x))
       UNION ALL
       ((SELECT x, 'own' FROM unnest(orgs) AS x UNION ALL SELECT x, 'joined' FROM unnest(joined) AS x)
        EXCEPT SELECT s.org_id, s.scope FROM public.erasure_orgs(p_person_id) s)) THEN
    RAISE EXCEPTION 'erase_account: the organizations of the person changed meanwhile; run it again'
      USING ERRCODE = 'serialization_failure';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(orgs) AS x WHERE NOT public.org_locked(x)) THEN
    RAISE EXCEPTION 'erase_account: account_not_locked' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF EXISTS (SELECT 1 FROM public.legal_holds h
              WHERE h.org_id = ANY (orgs) AND h.held_from <= clock_timestamp()
                AND (h.held_until IS NULL OR h.held_until > clock_timestamp())) THEN
    RAISE EXCEPTION 'erase_account: refused_legal_hold' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF EXISTS (SELECT 1 FROM public.jobs j WHERE j.org_id = ANY (orgs) AND j.status IN ('queued', 'claimed')
                AND j.kind NOT IN ('receipt_sign', 'receipt_resign'))
     OR EXISTS (SELECT 1 FROM public.verification_jobs v WHERE v.org_id = ANY (orgs) AND v.status IN ('queued', 'claimed'))
     OR EXISTS (SELECT 1 FROM public.actions a
                 WHERE a.org_id = ANY (orgs) AND a.execution_status IN ('QUEUED', 'DISPATCHING', 'UNKNOWN')) THEN
    RAISE EXCEPTION 'erase_account: refused_active_actions' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  -- A joined org: only work asked for with the person's own key there holds the erasure back.
  SELECT min(w.org_id::text)::uuid INTO o FROM (
      SELECT j.org_id, a.api_key_id FROM public.jobs j JOIN public.actions a ON a.id = j.action_id
       WHERE j.org_id = ANY (joined) AND j.status IN ('queued', 'claimed') AND j.kind NOT IN ('receipt_sign', 'receipt_resign')
      UNION ALL
      SELECT v.org_id, r.api_key_id FROM public.verification_jobs v JOIN public.verifications r ON r.id = v.verification_id
       WHERE v.org_id = ANY (joined) AND v.status IN ('queued', 'claimed')) w
    JOIN public.api_keys k ON k.id = w.api_key_id
    JOIN public.users u ON u.id = k.user_id AND u.person_id = p_person_id;
  IF o IS NOT NULL THEN
    RAISE EXCEPTION 'erase_account: refused_active_actions org=%', o USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  BEGIN
    theirs := public.erasure_apply_joined(p_person_id, joined);
    counts := theirs || public.erasure_apply(p_person_id, orgs, p_requested_by, p_reason, '{}'::jsonb);
    RAISE EXCEPTION 'erase_account: counted' USING ERRCODE = 'LRE02';
  EXCEPTION WHEN SQLSTATE 'LRE02' THEN
    NULL;
  END;
  IF NOT p_dry_run THEN
    theirs := public.erasure_apply_joined(p_person_id, joined);
    again := theirs || public.erasure_apply(p_person_id, orgs, p_requested_by, p_reason, counts);
    IF again IS DISTINCT FROM counts THEN
      RAISE EXCEPTION 'erase_account: the counted and the real pass differ' USING ERRCODE = 'internal_error';
    END IF;
  END IF;
  RETURN QUERY SELECT e.key, e.value::bigint FROM jsonb_each_text(counts) AS e ORDER BY e.key;
END
$$;
