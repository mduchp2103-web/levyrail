CREATE TABLE "erasure_columns" (
	"tbl" text NOT NULL,
	"col" text NOT NULL,
	"kind" text DEFAULT 'plain' NOT NULL,
	"pos" integer NOT NULL,
	CONSTRAINT "erasure_columns_tbl_col_pk" PRIMARY KEY("tbl","col"),
	CONSTRAINT "erasure_columns_kind_known" CHECK ("erasure_columns"."kind" IN ('plain', 'id', 'url', 'name', 'event'))
);

--> statement-breakpoint
-- LEV-010 slice L3a (ADR-010 §2.1, §2.3; docs/lev-010/spec-erasure.md §4): the narrow exception
-- to append-only, and the function that uses it.
-- * erasure_columns is the one catalog of content columns: what the append-only trigger lets
--   through and what erasure_redact() replaces are read from the same rows, so the two cannot
--   drift apart. A later migration that adds a content column adds its row here.
-- * The exception is made inside reject_append_only_change() (0002) and not by a new trigger
--   function per table (spec §4 proposed that): the deploy check infra/checks/rls-smoke.ts and
--   its reviewed list recognise an append-only table by this function, and every ledger keeps
--   one and the same guard. For a table that has no row in the catalog the function does what
--   it always did; for TRUNCATE and DELETE too.
-- * What it lets through, all of it required: an UPDATE of a row; the transaction-local setting
--   levyrail.erasure = on (set and unset by erasure_redact()); a marker row of the row's own org
--   (org_content_erasures: the setting alone opens nothing, any role can SET it); every column
--   outside the catalog unchanged; each content column either unchanged or, if it held a value,
--   now exactly its tombstone. No runtime role has UPDATE on these tables at all.
-- * Tombstones: 'plain' is {"erased":true} for jsonb and the text erased. Four columns cannot
--   take that because of a constraint they already have: action_agents.name is unique per org
--   ('id': erased:<row id>); cms_sites.base_url is unique per org and must be https ('url':
--   https://erased.invalid/<row id>); users.display_name is 'Erased account' (spec §3, 'name');
--   outbox_events.event must keep its id and type ('event').
REVOKE ALL ON "erasure_columns" FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "erasure_columns" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
INSERT INTO "erasure_columns" ("tbl", "col", "kind", "pos") VALUES
  ('action_agents', 'name', 'id', 1),
  ('action_events', 'reason', 'plain', 1), ('action_events', 'data', 'plain', 2),
  ('action_observations', 'evidence', 'plain', 1),
  ('action_snapshots', 'content', 'plain', 1),
  ('cms_sites', 'base_url', 'url', 1),
  ('cost_alerts', 'data', 'plain', 1),
  ('cost_events', 'reason', 'plain', 1), ('cost_events', 'data', 'plain', 2),
  ('execution_reports', 'usage_result', 'plain', 1),
  ('kill_switches', 'reason', 'plain', 1),
  ('outbox_deliveries', 'error', 'plain', 1),
  ('outbox_events', 'event', 'event', 1),
  ('policies', 'document', 'plain', 1),
  ('users', 'display_name', 'name', 1),
  ('vat_info_blocks', 'block', 'plain', 1),
  ('verification_results', 'evidence', 'plain', 1),
  ('wallet_limit_events', 'before', 'plain', 1), ('wallet_limit_events', 'after', 'plain', 2);
--> statement-breakpoint
CREATE TRIGGER erasure_columns_append_only BEFORE UPDATE OR DELETE ON "erasure_columns"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER erasure_columns_no_truncate BEFORE TRUNCATE ON "erasure_columns"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- Internal: the tombstone of one content value, as jsonb (a text column's is a JSON string).
-- p_old is the value being replaced, p_id the row's id.
CREATE FUNCTION erasure_tombstone(p_kind text, p_old jsonb, p_id text) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE p_kind
    WHEN 'id' THEN to_jsonb('erased:' || p_id)
    WHEN 'url' THEN to_jsonb('https://erased.invalid/' || p_id)
    WHEN 'name' THEN to_jsonb('Erased account'::text)
    WHEN 'event' THEN jsonb_build_object('erased', true, 'id', p_old -> 'id', 'type', p_old -> 'type')
    WHEN 'plain' THEN CASE WHEN jsonb_typeof(p_old) = 'string' THEN to_jsonb('erased'::text)
                           ELSE '{"erased":true}'::jsonb END
  END;
$$;
--> statement-breakpoint
-- Internal: whether the change of one row of p_tbl is the erasure of its content and nothing
-- else. The rows are to_jsonb(OLD) and to_jsonb(NEW).
CREATE FUNCTION erasure_change_ok(p_tbl text, p_old jsonb, p_new jsonb) RETURNS boolean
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
            OR (p_new -> c.col) IS DISTINCT FROM public.erasure_tombstone(c.kind, p_old -> c.col, p_old ->> 'id')) THEN
      RETURN false;
    END IF;
    p_old := p_old - c.col;
    p_new := p_new - c.col;
  END LOOP;
  RETURN n > 0 AND p_old = p_new;
END
$$;
--> statement-breakpoint
-- 0002, with the one exception above. Everything else is refused as before, with the same
-- message and SQLSTATE, for every role and for the owner.
CREATE OR REPLACE FUNCTION reject_append_only_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_LEVEL = 'ROW' AND TG_OP = 'UPDATE' THEN
    IF current_setting('levyrail.erasure', true) = 'on' THEN
      IF public.erasure_change_ok(TG_TABLE_NAME::text, to_jsonb(OLD), to_jsonb(NEW)) THEN
        RETURN NEW;
      END IF;
    END IF;
  END IF;
  RAISE EXCEPTION 'table % is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
-- Internal: replaces every content value of an erased org by its tombstone and says how many
-- rows of each table it changed. Called by erase_account() (a later slice) after it has locked
-- the org and inserted the marker; run again it changes nothing. A kill switch reason is a
-- person's own words only on a row a user made: an operator's and the system's stay.
CREATE FUNCTION erasure_redact(p_org uuid) RETURNS TABLE (tbl text, rows bigint)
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
    -- A table without an id column (vat_info_blocks) has only 'plain' columns, which do not use it.
    idx := CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
                             WHERE a.attrelid = format('public.%I', t.name)::regclass
                               AND a.attname = 'id' AND NOT a.attisdropped)
                THEN 'id::text' ELSE 'NULL::text' END;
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
                   CASE WHEN t.name = 'kill_switches' THEN ' AND actor_kind = ''user''' ELSE '' END)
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
REVOKE ALL ON FUNCTION erasure_tombstone(text, jsonb, text), erasure_change_ok(text, jsonb, jsonb),
  erasure_redact(uuid) FROM PUBLIC;
