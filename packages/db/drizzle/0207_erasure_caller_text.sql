-- ADR-010 §2.11 point 4: the rest of the text a caller chose is erased too.
--  * verifications.object_id and .object_key: kind 'id', by erasure_redact_keys() (the table has its
--    own guards, which let exactly this through).
--  * usage_records.provider and .provider_request_id of a self-reported row, and
--    x402_reports.transaction: rows of the catalog, kind 'id'. x402_reports has no id column: its key
--    report_id stands for it. A row of source 'provider' holds the provider's own id and is kept.
--  * connector_evidence_keys: the object id is part of the primary key, so the rows of the org are
--    deleted, the one DELETE an append-only table allows, under the setting and the marker.
--  * A row stored during or after the erasure takes the tombstone, or is refused (§2.8).
--  * Orgs erased already are redacted at the end.
--> statement-breakpoint
INSERT INTO erasure_columns (tbl, col, kind, pos) VALUES
  ('usage_records', 'provider', 'id', 1), ('usage_records', 'provider_request_id', 'id', 2),
  ('x402_reports', 'transaction', 'id', 1);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION erasure_change_ok(p_tbl text, p_old jsonb, p_new jsonb) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  c record;
  n integer := 0;
BEGIN
  IF p_old ->> 'org_id' IS NULL OR NOT EXISTS (
       SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = (p_old ->> 'org_id')::uuid) THEN
    RETURN false;
  END IF;
  FOR c IN SELECT x.col, x.kind FROM public.erasure_columns x WHERE x.tbl = p_tbl LOOP
    n := n + 1;
    IF (p_new -> c.col) IS DISTINCT FROM (p_old -> c.col)
       AND (jsonb_typeof(p_old -> c.col) = 'null'
            OR (p_new -> c.col) IS DISTINCT FROM public.erasure_tombstone(c.kind, p_old -> c.col, coalesce(p_old ->> 'id', p_old ->> 'report_id'))) THEN
      RETURN false;
    END IF;
    p_old := p_old - c.col;
    p_new := p_new - c.col;
  END LOOP;
  RETURN n > 0 AND p_old = p_new;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION erasure_redact(p_org uuid) RETURNS TABLE (tbl text, rows bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  t record;
  sets text;
  conds text;
  n bigint;
  idx text;
BEGIN
  IF p_org IS NULL OR NOT EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = p_org) THEN
    RAISE EXCEPTION 'erasure: the content of % is not marked as erased', p_org
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  PERFORM set_config('levyrail.erasure', 'on', true);
  FOR t IN
    SELECT x.tbl AS name,
           array_agg(x.col ORDER BY x.pos) AS cols, array_agg(x.kind ORDER BY x.pos) AS kinds
    FROM public.erasure_columns x GROUP BY x.tbl ORDER BY x.tbl
  LOOP
    -- The row's id, or its report_id (x402_reports). A table with neither (vat_info_blocks) has only
    -- 'plain' columns, which do not use it.
    SELECT coalesce(min(a.attname::text), 'NULL') || '::text' INTO idx
      FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = format('public.%I', t.name)::regclass
        AND a.attname IN ('id', 'report_id') AND NOT a.attisdropped;
    -- to_jsonb(col) is the value as the guard sees it; #>> '{}' turns a tombstone that is a JSON
    -- string back into text for a text column.
    SELECT string_agg(format(
             '%1$I = CASE WHEN %1$I IS NULL THEN %1$I ELSE %2$s END', c.col,
             CASE WHEN a.atttypid = 'pg_catalog.jsonb'::regtype
                  THEN format('public.erasure_tombstone(%L, to_jsonb(%I), %s)', c.kind, c.col, idx)
                  ELSE format('public.erasure_tombstone(%L, to_jsonb(%I), %s) #>> ''{}''', c.kind, c.col, idx) END), ', '),
           string_agg(format(
             '(%1$I IS NOT NULL AND to_jsonb(%1$I) IS DISTINCT FROM public.erasure_tombstone(%2$L, to_jsonb(%1$I), %3$s))',
             c.col, c.kind, idx), ' OR ')
      INTO sets, conds
      FROM unnest(t.cols, t.kinds) AS c(col, kind)
      JOIN pg_catalog.pg_attribute a
        ON a.attrelid = format('public.%I', t.name)::regclass AND a.attname = c.col;
    EXECUTE format('UPDATE public.%I SET %s WHERE org_id = $1 AND (%s)%s', t.name, sets, conds,
                   CASE t.name WHEN 'kill_switches' THEN ' AND actor_kind = ''user'''
                               WHEN 'usage_records' THEN ' AND source = ''self_reported''' ELSE '' END)
      USING p_org;
    GET DIAGNOSTICS n = ROW_COUNT;
    tbl := t.name;
    rows := n;
    RETURN NEXT;
  END LOOP;
  PERFORM set_config('levyrail.erasure', 'off', true);
END
$$;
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
             THEN public.erasure_tombstone(kind, row_json -> col, coalesce(row_json ->> 'id', row_json ->> 'report_id'))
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
CREATE OR REPLACE FUNCTION reject_append_only_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_LEVEL = 'ROW' AND TG_OP = 'UPDATE' THEN
    IF current_setting('levyrail.erasure', true) = 'on' THEN
      IF public.erasure_change_ok(TG_TABLE_NAME::text, to_jsonb(OLD), to_jsonb(NEW)) THEN
        RETURN NEW;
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
         OR (orig.org_id, orig.type, orig.provider, orig.account_id,
             -- of an erased org the original keeps only its tombstone (ADR-010 §2.11 point 4)
             CASE WHEN orig.object_id = 'erased:' || orig.id::text AND EXISTS (
                    SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = orig.org_id)
                  THEN NEW.object_id ELSE orig.object_id END, orig.since,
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
  -- ADR-010 §2.11 point 4: so do the object the caller named and the one the read found.
  IF current_setting('levyrail.erasure', true) = 'on'
     AND EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = OLD.org_id)
     AND (to_jsonb(NEW) - 'object_id' - 'object_key') = (to_jsonb(OLD) - 'object_id' - 'object_key')
     AND NEW.object_id IS NOT DISTINCT FROM (CASE WHEN OLD.object_id IS NOT NULL THEN 'erased:' || OLD.id::text END)
     AND NEW.object_key IS NOT DISTINCT FROM (CASE WHEN OLD.object_key IS NOT NULL THEN 'erased:' || OLD.id::text END) THEN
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
CREATE OR REPLACE FUNCTION verifications_object_key_once() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.object_key IS NOT NULL THEN
      RAISE EXCEPTION 'verifications: the object key is written with the verdict' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.object_key IS DISTINCT FROM OLD.object_key
        AND NOT (OLD.state = 'reading' AND NEW.state = 'done' AND OLD.object_key IS NULL)
        -- the tombstone, by the erasure of an erased org
        AND NOT (current_setting('levyrail.erasure', true) = 'on' AND OLD.object_key IS NOT NULL
                 AND NEW.object_key = 'erased:' || OLD.id::text
                 AND EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = OLD.org_id)) THEN
    RAISE EXCEPTION 'verifications: the object key is written once, with the verdict'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION erasure_redact_keys(p_org uuid) RETURNS TABLE (tbl text, rows bigint)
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
  UPDATE public.verifications v
     SET object_id = CASE WHEN v.object_id IS NOT NULL THEN 'erased:' || v.id::text END,
         object_key = CASE WHEN v.object_key IS NOT NULL THEN 'erased:' || v.id::text END
   WHERE v.org_id = p_org AND (v.object_id <> 'erased:' || v.id::text OR v.object_key <> 'erased:' || v.id::text);
  GET DIAGNOSTICS n = ROW_COUNT;
  tbl := 'verification_objects'; rows := n; RETURN NEXT;
  DELETE FROM public.connector_evidence_keys c WHERE c.org_id = p_org;
  GET DIAGNOSTICS n = ROW_COUNT;
  tbl := 'connector_evidence_keys'; rows := n; RETURN NEXT;
  -- Self-reported usage that already looks like a tombstone, newest first, for the same reason.
  FOR rid IN SELECT u.id FROM public.usage_records u
              WHERE u.org_id = p_org AND u.source = 'self_reported' AND u.provider_request_id LIKE 'erased:%'
                AND (u.provider, u.provider_request_id) <> ('erased:' || u.id::text, 'erased:' || u.id::text)
              ORDER BY u.recorded_at DESC, u.id DESC LOOP
    UPDATE public.usage_records u SET provider = 'erased:' || u.id::text, provider_request_id = 'erased:' || u.id::text
     WHERE u.id = rid;
    early := early + 1;
  END LOOP;
  -- The workflows' other keys are left to erasure_redact() (catalog), which runs after this.
  tbl := 'early'; rows := early; RETURN NEXT;
  PERFORM set_config('levyrail.erasure', 'off', true);
END
$$;
--> statement-breakpoint
DROP TRIGGER zz_erasure_guard ON "verifications";
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "verifications"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('tombstone', 'external', 'payload', 'idempotency_key=id', 'object_id=id');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "x402_reports"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('tombstone', 'transaction=id');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "usage_records"
  FOR EACH ROW WHEN (NEW.source = 'self_reported')
  EXECUTE FUNCTION erasure_guard('tombstone', 'provider=id', 'provider_request_id=id');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "connector_evidence_keys"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
DO $$
DECLARE
  o uuid;
BEGIN
  FOR o IN SELECT e.org_id FROM public.org_content_erasures e ORDER BY e.org_id LOOP
    PERFORM public.erasure_redact_keys(o);
    PERFORM public.erasure_redact(o);
  END LOOP;
END
$$;
--> statement-breakpoint
SET CONSTRAINTS ALL IMMEDIATE;
