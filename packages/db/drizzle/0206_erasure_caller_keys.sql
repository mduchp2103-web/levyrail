-- R6PD-2 group 1 (ADR-010 §2.11, PR #2836): the strings the caller chose are erased too. Six
-- columns: actions, workflows, execution_tokens and verifications .idempotency_key, and
-- execution_reports .idempotency_key and .external_action_id.
--  * Tombstones: kind 'id' (erased:<row id>) for workflows, execution_tokens, execution_reports and
--    verifications; a new kind 'key' for actions only, which keeps a person's user:<user id>: prefix
--    (its CHECK asks for it; in verifications an agent may store any user:<uuid>: string, so 'id').
--  * workflows and execution_reports are append-only: their columns become rows of the catalog.
--    actions, execution_tokens and verifications have guards of their own and stay out of it
--    (the catalog's tables all carry reject_append_only_change): a new erasure_redact_keys() changes
--    them, and each guard lets exactly that change through, under the setting and the marker.
--  * The write guard (§2.8) learns col=kind arguments, so a row stored during or after the erasure
--    takes the tombstone and not the plain text 'erased', which would collide on a unique key.
--  * Orgs erased already are redacted at the end.
--> statement-breakpoint
CREATE OR REPLACE FUNCTION erasure_tombstone(p_kind text, p_old jsonb, p_id text) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE p_kind
    WHEN 'id' THEN to_jsonb('erased:' || p_id)
    -- 0206: a person's key keeps its user:<user id>: prefix (42 characters), nothing else.
    WHEN 'key' THEN to_jsonb(CASE WHEN (p_old #>> '{}') ~ '^user:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:'
                                  THEN left(p_old #>> '{}', 42) ELSE '' END || 'erased:' || p_id)
    WHEN 'url' THEN to_jsonb('https://erased.invalid/' || p_id)
    WHEN 'name' THEN to_jsonb('Erased account'::text)
    WHEN 'event' THEN jsonb_build_object('erased', true, 'id', p_old -> 'id', 'type', p_old -> 'type')
    WHEN 'plain' THEN CASE WHEN jsonb_typeof(p_old) = 'string' THEN to_jsonb('erased'::text)
                           ELSE '{"erased":true}'::jsonb END
  END;
$$;
--> statement-breakpoint
INSERT INTO "erasure_columns" ("tbl", "col", "kind", "pos") VALUES
  ('execution_reports', 'idempotency_key', 'id', 2), ('execution_reports', 'external_action_id', 'id', 3),
  ('workflows', 'idempotency_key', 'id', 1);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION erasure_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  row_json jsonb;
  patch jsonb := '{}'::jsonb;
  col text;
  kind text;
  i integer;
BEGIN
  IF public.erasure_pass(NEW.org_id) IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_ARGV[0] = 'refuse' THEN
    RAISE EXCEPTION 'content_erased: the content of this organization was erased; % takes no new row', TG_TABLE_NAME
      USING ERRCODE = 'LRE01';
  END IF;
  IF TG_ARGV[0] IS DISTINCT FROM 'tombstone' OR TG_NARGS < 2 THEN
    RAISE EXCEPTION 'erasure guard: % has no mode or no column', TG_TABLE_NAME USING ERRCODE = 'internal_error';
  END IF;
  row_json := to_jsonb(NEW);
  FOR i IN 1 .. TG_NARGS - 1 LOOP
    -- 0206: an argument col=kind takes that tombstone of the row (erasure_tombstone), not the
    -- plain one, for a column whose value is unique or checked.
    col := split_part(TG_ARGV[i], '=', 1);
    kind := nullif(split_part(TG_ARGV[i], '=', 2), '');
    IF NOT row_json ? col THEN
      RAISE EXCEPTION 'erasure guard: % has no column %', TG_TABLE_NAME, col USING ERRCODE = 'internal_error';
    END IF;
    IF jsonb_typeof(row_json -> col) <> 'null'
       AND (row_json -> col) IS DISTINCT FROM to_jsonb('content_erased'::text) THEN
      patch := patch || jsonb_build_object(col,
        CASE WHEN kind IS NOT NULL
             THEN public.erasure_tombstone(kind, row_json -> col, row_json ->> 'id')
             WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
                          WHERE a.attrelid = TG_RELID AND a.attname = col
                            AND a.atttypid = 'pg_catalog.jsonb'::regtype)
             THEN '{"erased":true}'::jsonb ELSE to_jsonb('erased'::text) END);
    END IF;
  END LOOP;
  RETURN jsonb_populate_record(NEW, patch);
END
$$;
--> statement-breakpoint
DROP TRIGGER zz_erasure_guard ON "execution_reports";
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "execution_reports"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('tombstone', 'usage_result', 'idempotency_key=id', 'external_action_id=id');
--> statement-breakpoint
DROP TRIGGER zz_erasure_guard ON "verifications";
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "verifications"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('tombstone', 'external', 'payload', 'idempotency_key=id');
--> statement-breakpoint
-- A new workflow or token of an erased org has no meaning (its keys are revoked), as a snapshot.
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "workflows"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "execution_tokens"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
CREATE OR REPLACE FUNCTION guard_actions() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.authorization_status <> 'PENDING' OR NEW.execution_status <> 'NOT_STARTED'
       OR NEW.verification_status <> 'NOT_CHECKED' OR NEW.closed_at IS NOT NULL
       OR NEW.evidence_level IS NOT NULL THEN
      RAISE EXCEPTION 'actions: a new action starts PENDING / NOT_STARTED / NOT_CHECKED with no evidence level'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  -- 0206 (R6PD-2): the erasure of an erased org's key, and nothing else.
  IF TG_OP = 'UPDATE' AND current_setting('levyrail.erasure', true) = 'on'
     AND EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = OLD.org_id)
     AND (to_jsonb(NEW) - 'idempotency_key') = (to_jsonb(OLD) - 'idempotency_key')
     AND NEW.idempotency_key = public.erasure_tombstone('key', to_jsonb(OLD.idempotency_key), OLD.id::text) #>> '{}' THEN
    RETURN NEW;
  END IF;
  IF TG_OP <> 'UPDATE' OR pg_trigger_depth() < 2
     OR current_setting('levyrail.action_apply', true) IS DISTINCT FROM OLD.id::text
     OR (to_jsonb(NEW) - ARRAY['authorization_status', 'execution_status', 'verification_status', 'closed_at', 'evidence_level'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['authorization_status', 'execution_status', 'verification_status', 'closed_at', 'evidence_level'])
     OR (OLD.closed_at IS NOT NULL AND NEW.closed_at IS DISTINCT FROM OLD.closed_at) THEN
    RAISE EXCEPTION 'actions: state changes only through action_events'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION guard_execution_tokens() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- 0206 (R6PD-2): the erasure of an erased org's key, and nothing else.
  IF TG_OP = 'UPDATE' AND current_setting('levyrail.erasure', true) = 'on'
     AND EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = OLD.org_id)
     AND (to_jsonb(NEW) - 'idempotency_key') = (to_jsonb(OLD) - 'idempotency_key')
     AND NEW.idempotency_key = public.erasure_tombstone('id', to_jsonb(OLD.idempotency_key), OLD.id::text) #>> '{}' THEN
    RETURN NEW;
  END IF;
  IF TG_OP <> 'UPDATE'
     OR (to_jsonb(NEW) - ARRAY['redeemed_at', 'revoked_at'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['redeemed_at', 'revoked_at'])
     OR (OLD.redeemed_at IS NOT NULL AND NEW.redeemed_at IS DISTINCT FROM OLD.redeemed_at)
     OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at) THEN
    RAISE EXCEPTION 'execution_tokens: a token row only gains redeemed_at or revoked_at, once'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION verifications_guard() RETURNS trigger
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
  -- 0206 (R6PD-2): the caller's key of an erased org becomes its tombstone, and nothing else.
  IF current_setting('levyrail.erasure', true) = 'on'
     AND EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = OLD.org_id)
     AND OLD.idempotency_key IS NOT NULL
     AND (to_jsonb(NEW) - 'idempotency_key') = (to_jsonb(OLD) - 'idempotency_key')
     AND NEW.idempotency_key = public.erasure_tombstone('id', to_jsonb(OLD.idempotency_key), OLD.id::text) #>> '{}' THEN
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
-- Internal: the keys of an erased org in the three tables with their own guards, replaced by their
-- tombstone, and first, newest first, every stored key that already looks like a tombstone (also in
-- workflows); how many rows of each it changed. Called by erasure_apply() before erasure_redact(),
-- and below for the orgs erased already; run again it changes nothing.
CREATE FUNCTION erasure_redact_keys(p_org uuid) RETURNS TABLE (tbl text, rows bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  n bigint;
  early bigint := 0;
  g record;
  rid uuid;
BEGIN
  IF p_org IS NULL OR NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = p_org) THEN
    RAISE EXCEPTION 'erasure: the content of % is not marked as erased', p_org
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  PERFORM set_config('levyrail.erasure', 'on', true);
  -- First the stored keys that already look like a tombstone (the caller may store any string), one
  -- by one, newest first: a key can name only an id that was committed before it was stored, so the
  -- row that names another is the newer one, and its own tombstone frees that value first (#2836).
  -- Then the rest in one statement: each tombstone holds its own row id, so they cannot collide.
  FOR g IN SELECT * FROM (VALUES ('actions', 'key'), ('verifications', 'id'), ('workflows', 'id')) AS x(name, kind) LOOP
    FOR rid IN EXECUTE format(
        'SELECT id FROM public.%I WHERE org_id = $1 AND idempotency_key ~ %L
                AND idempotency_key <> public.erasure_tombstone(%L, to_jsonb(idempotency_key), id::text) #>> ''{}''
          ORDER BY created_at DESC, id DESC',
        g.name, '^(user:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:)?erased:', g.kind)
      USING p_org LOOP
      EXECUTE format('UPDATE public.%I SET idempotency_key = public.erasure_tombstone(%L, to_jsonb(idempotency_key), id::text) #>> ''{}'' WHERE id = $1',
                     g.name, g.kind) USING rid;
      early := early + 1;
    END LOOP;
  END LOOP;
  UPDATE public.actions a
     SET idempotency_key = public.erasure_tombstone('key', to_jsonb(a.idempotency_key), a.id::text) #>> '{}'
   WHERE a.org_id = p_org
     AND a.idempotency_key <> public.erasure_tombstone('key', to_jsonb(a.idempotency_key), a.id::text) #>> '{}';
  GET DIAGNOSTICS n = ROW_COUNT;
  tbl := 'actions'; rows := n; RETURN NEXT;
  UPDATE public.execution_tokens t
     SET idempotency_key = public.erasure_tombstone('id', to_jsonb(t.idempotency_key), t.id::text) #>> '{}'
   WHERE t.org_id = p_org
     AND t.idempotency_key <> public.erasure_tombstone('id', to_jsonb(t.idempotency_key), t.id::text) #>> '{}';
  GET DIAGNOSTICS n = ROW_COUNT;
  tbl := 'execution_tokens'; rows := n; RETURN NEXT;
  UPDATE public.verifications v
     SET idempotency_key = public.erasure_tombstone('id', to_jsonb(v.idempotency_key), v.id::text) #>> '{}'
   WHERE v.org_id = p_org AND v.idempotency_key IS NOT NULL
     AND v.idempotency_key <> public.erasure_tombstone('id', to_jsonb(v.idempotency_key), v.id::text) #>> '{}';
  GET DIAGNOSTICS n = ROW_COUNT;
  tbl := 'verifications'; rows := n; RETURN NEXT;
  -- The workflows' other keys are left to erasure_redact() (catalog), which runs after this.
  tbl := 'early'; rows := early; RETURN NEXT;
  PERFORM set_config('levyrail.erasure', 'off', true);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION erasure_redact_keys(uuid) FROM PUBLIC;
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
-- Stored keys that already look like a tombstone: reported, never a stop (the erasure takes them
-- first, newest first). Then the orgs erased before this migration (erase_account returns early).
DO $$
DECLARE
  o uuid;
  k bigint;
BEGIN
  SELECT (SELECT count(*) FROM public.actions WHERE idempotency_key ~ '^(user:[0-9a-f-]{36}:)?erased:')
       + (SELECT count(*) FROM public.verifications WHERE idempotency_key ~ '^(user:[0-9a-f-]{36}:)?erased:')
       + (SELECT count(*) FROM public.workflows WHERE idempotency_key ~ '^erased:') INTO k;
  RAISE NOTICE 'R6PD-2: % stored keys look like a tombstone', k;
  FOR o IN SELECT e.org_id FROM public.org_content_erasures e ORDER BY e.org_id LOOP
    PERFORM count(*) FROM public.erasure_redact_keys(o);
    PERFORM count(*) FROM public.erasure_redact(o);
  END LOOP;
END
$$;
--> statement-breakpoint
SET CONSTRAINTS ALL IMMEDIATE;
--> statement-breakpoint
-- The signer of a receipt locked its action first and passed the erasure gate only with its insert.
-- The erasure above now updates actions while it holds the gate, so the two could end each other in a
-- deadlock. The writer passes the gate first (ADR-017a: the gate is the first lock). Otherwise the
-- body is that of 0117; grants stay (REPLACE).
CREATE OR REPLACE FUNCTION record_receipt_signature(p_job uuid, p_claim uuid, p_payload bytea, p_payload_sha256 bytea,
                                         p_kid text, p_signature bytea, p_now timestamptz)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j public.jobs%ROWTYPE;
  k public.receipt_signing_keys%ROWTYPE;
  st timestamptz := pg_catalog.statement_timestamp();
  txt text;
  doc jsonb;
  content jsonb;
  latest_content jsonb;
  sb boolean;
  es text;
  v integer;
  latest integer;
  latest_payload bytea;
  latest_seq integer;
  latest_reports integer;
  cur_seq integer;
  cur_reports integer;
BEGIN
  -- Steps 5–7 read the action's rows after taking the locks: only a READ COMMITTED statement sees
  -- what committed before the lock was granted (C4 S1 on #1429).
  IF pg_catalog.current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION 'record_receipt_signature: call it in a READ COMMITTED transaction'
      USING ERRCODE = 'feature_not_supported';
  END IF;
  -- 1. the claim; org and action from the job row, never from the caller
  SELECT * INTO j FROM public.jobs WHERE id = p_job AND app_org_visible(org_id);
  IF NOT FOUND OR j.kind NOT IN ('receipt_sign', 'receipt_resign') THEN
    RAISE EXCEPTION 'record_receipt_signature: not a signing job' USING ERRCODE = 'check_violation';
  END IF;
  -- 0206: the erasure gate before the job's and the action's row; whether the org is erased is
  -- answered below, after the claim, as before.
  PERFORM public.erasure_pass(j.org_id);
  PERFORM public.assert_job_claim(p_job, p_claim, j.kind, j.action_id, j.org_id, p_now);
  -- 2. both locks of the action's writers
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(j.action_id::text, 0));
  SELECT a.sandbox, a.execution_status INTO sb, es
    FROM public.actions a WHERE a.id = j.action_id AND a.org_id = j.org_id FOR UPDATE;
  -- as receipt_sign_input: an erased org first (LRR02, the job ends as done); no job is ever queued
  -- for a sandbox or open action, refused here too (defence in depth)
  IF EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = j.org_id) THEN
    RAISE EXCEPTION 'receipt_org_erased' USING ERRCODE = 'LRR02';
  END IF;
  IF sb IS NOT FALSE THEN -- not found, or a sandbox action
    RAISE EXCEPTION 'record_receipt_signature: this action is not signed' USING ERRCODE = 'check_violation';
  END IF;
  IF es NOT IN ('SUCCEEDED', 'FAILED', 'UNKNOWN') THEN
    RAISE EXCEPTION 'record_receipt_signature: the execution is not closed' USING ERRCODE = 'check_violation';
  END IF;
  -- 3. bytes
  IF p_payload IS NULL OR p_payload_sha256 IS DISTINCT FROM pg_catalog.sha256(p_payload)
     OR pg_catalog.length(p_signature) IS DISTINCT FROM 64 OR pg_catalog.length(p_payload) > 16384 THEN
    RAISE EXCEPTION 'record_receipt_signature: malformed input' USING ERRCODE = 'check_violation';
  END IF;
  BEGIN
    txt := pg_catalog.convert_from(p_payload, 'UTF8');
    doc := txt::jsonb;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'record_receipt_signature: malformed input' USING ERRCODE = 'check_violation';
  END;
  -- ASCII only (ADR-018 §2), an object, no duplicate key that a verifier could read otherwise, the
  -- JCS form of itself, a string iss and the one number: receipt_version as plain digits (jsonb
  -- would read 1e0 as 1). NULL anywhere is a refusal (IS NOT FALSE), never a pass.
  IF (pg_catalog.octet_length(txt) <> pg_catalog.char_length(txt) OR jsonb_typeof(doc) <> 'object'
      OR NOT public.receipt_json_no_dup_keys(txt::json) OR txt <> public.receipt_jcs(doc)
      OR jsonb_typeof(doc->'iss') <> 'string' OR p_kid IS NULL
      OR jsonb_typeof(doc->'receipt_version') <> 'number'
      OR (doc->>'receipt_version') !~ '^[1-9][0-9]{0,8}$'
      OR txt !~ ('"receipt_version":' || (doc->>'receipt_version') || '[,}]')) IS NOT FALSE THEN
    RAISE EXCEPTION 'record_receipt_signature: malformed input' USING ERRCODE = 'check_violation';
  END IF;
  -- 4. the key at the statement time; iss is the key's issuer. FOR SHARE: a revocation waits for a
  -- signer in flight, and a signer after it sees the revocation (no row signed by a key revoked
  -- before the signer committed, so the re-sign function never misses one).
  SELECT * INTO k FROM public.receipt_signing_keys WHERE kid = p_kid FOR SHARE;
  IF NOT FOUND OR k.activated_at > st OR k.retired_at IS NOT NULL OR k.revoked_at IS NOT NULL
     OR doc->>'iss' IS DISTINCT FROM k.issuer THEN
    RAISE EXCEPTION 'receipt_key_unusable' USING ERRCODE = 'LRR04';
  END IF;
  -- 5. what was signed: the shared builder's content, read after the locks
  content := doc - 'iss' - 'receipt_version';
  IF content IS DISTINCT FROM public.receipt_payload_core(j.action_id) THEN
    RAISE EXCEPTION 'receipt_content_changed' USING ERRCODE = 'LRR03';
  END IF;
  -- 6. the version (checked as plain digits in step 3)
  v := (doc->>'receipt_version')::integer;
  SELECT s.receipt_version, s.payload, s.basis_event_seq, s.basis_report_count
    INTO latest, latest_payload, latest_seq, latest_reports
    FROM public.receipt_signatures s WHERE s.action_id = j.action_id
   ORDER BY s.receipt_version DESC, s.signed_at DESC LIMIT 1;
  latest := coalesce(latest, 0);
  latest_content := pg_catalog.convert_from(latest_payload, 'UTF8')::jsonb - 'iss' - 'receipt_version';
  SELECT coalesce(max(e.seq), 0) INTO cur_seq FROM public.action_events e WHERE e.action_id = j.action_id;
  SELECT count(*) INTO cur_reports FROM public.execution_reports r WHERE r.action_id = j.action_id;
  IF v = latest AND EXISTS (SELECT 1 FROM public.receipt_signatures s
              WHERE s.action_id = j.action_id AND s.receipt_version = v AND s.kid = p_kid AND s.payload = p_payload) THEN
    RAISE EXCEPTION 'receipt_already_signed' USING ERRCODE = 'LRR01';
  ELSIF v = latest AND p_payload = latest_payload
        AND NOT EXISTS (SELECT 1 FROM public.receipt_signatures s
                         WHERE s.action_id = j.action_id AND s.receipt_version = v AND s.kid = p_kid) THEN
    NULL; -- same version, another key
  ELSIF j.kind = 'receipt_sign' AND v = latest + 1
        AND (latest = 0 OR (content IS DISTINCT FROM latest_content
                            AND (cur_seq, cur_reports) > (latest_seq, latest_reports))) THEN
    NULL; -- new version: new content with a newer basis
  ELSIF latest > 0 AND v IN (latest, latest + 1) AND content IS DISTINCT FROM latest_content
        AND (j.kind = 'receipt_resign' OR (cur_seq, cur_reports) <= (latest_seq, latest_reports)) THEN
    RAISE EXCEPTION 'receipt_drift' USING ERRCODE = 'LRR05';
  ELSE
    RAISE EXCEPTION 'record_receipt_signature: version out of order' USING ERRCODE = 'check_violation';
  END IF;
  -- 7. erased? then insert and end the job
  IF EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = j.org_id) THEN
    RAISE EXCEPTION 'receipt_org_erased' USING ERRCODE = 'LRR02';
  END IF;
  BEGIN
    INSERT INTO public.receipt_signatures (id, org_id, action_id, receipt_version, kid, payload, payload_sha256,
                                           signature, basis_event_seq, basis_report_count)
      VALUES (gen_random_uuid(), j.org_id, j.action_id, v, p_kid, p_payload, p_payload_sha256,
              p_signature, cur_seq, cur_reports);
  EXCEPTION WHEN SQLSTATE 'LRE01' THEN
    RAISE EXCEPTION 'receipt_org_erased' USING ERRCODE = 'LRR02';
  END;
  IF public.finish_job(p_job, 'done', p_claim) IS NOT TRUE THEN
    RAISE EXCEPTION 'job %: not a live signing claim', p_job USING ERRCODE = 'lock_not_available';
  END IF;
  RETURN v;
END
$$;
