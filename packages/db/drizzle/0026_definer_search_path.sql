-- Issue #208 (found by the independent reviews of 0025 and of this migration).
--
-- 1. search_path. Every SECURITY DEFINER function so far pinned `search_path = pg_catalog, public`.
--    When pg_temp is not listed, PostgreSQL searches it FIRST for relations and types, and the
--    runtime role may create temporary objects: a temp table or view named like a real table was
--    used by these functions instead of the real one, and its triggers and view functions ran as
--    the function's owner (DDL, RLS bypass). A function's own SET also applies when it is INVOKER
--    and fired as a trigger inside a definer function, so those are covered too.
--    Every function of schema public that is SECURITY DEFINER or sets a search_path now has
--    exactly `pg_catalog, public, pg_temp`, or `pg_catalog, pg_temp` where it listed only
--    pg_catalog. The list comes from pg_proc so that none is missed; anything else stops the
--    migration. Function bodies are not changed by this block.
DO $$
DECLARE
  f record;
  new_path text;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure AS sig,
           (SELECT substring(c FROM '^search_path=(.*)$') FROM unnest(p.proconfig) c
            WHERE c LIKE 'search_path=%') AS path
    FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND (p.prosecdef OR EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%'))
  LOOP
    new_path := CASE regexp_replace(coalesce(f.path, 'pg_catalog, public'), '\s+', '', 'g')
      WHEN 'pg_catalog,public' THEN 'pg_catalog, public, pg_temp'
      WHEN 'pg_catalog,public,pg_temp' THEN 'pg_catalog, public, pg_temp'
      WHEN 'pg_catalog' THEN 'pg_catalog, pg_temp'
      WHEN 'pg_catalog,pg_temp' THEN 'pg_catalog, pg_temp'
      ELSE NULL END;
    IF new_path IS NULL THEN
      RAISE EXCEPTION 'function % has an unreviewed search_path: %', f.sig, f.path;
    END IF;
    IF f.path IS DISTINCT FROM new_path THEN
      EXECUTE format('ALTER FUNCTION %s SET search_path = %s', f.sig, new_path);
    END IF;
  END LOOP;
END
$$;
--> statement-breakpoint
-- 2. check_event_org_visible (0024) named pg_class and pg_roles without a schema. With a
--    temporary `pg_class` it ran the caller's code as the owner inside claim_jobs, and with a
--    temporary `pg_roles` a tenant switched the check off and read another tenant's status again.
--    The catalogs are now schema-qualified (the search_path was fixed by the block above).
CREATE OR REPLACE FUNCTION check_event_org_visible() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF current_user <> (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID)
     AND (SELECT r.rolsuper OR r.rolbypassrls FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) IS NOT TRUE
     AND public.app_org_visible(NEW.org_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'new row violates row-level security policy for table "%"', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- 3. org_of(regclass, uuid) (0007) was executable by PUBLIC and reads any table by name as the
--    owner: a tenant asked which org owns any row of any table (RLS bypassed), and a regclass of
--    a temporary view ran the caller's code as the owner. It is an internal helper of the
--    same-org triggers, which run as the owner: nobody else may call it, and it reads only tables
--    of schema public.
CREATE OR REPLACE FUNCTION org_of(tbl regclass, row_id uuid) RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE o uuid;
BEGIN
  IF (SELECT c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
      FROM pg_catalog.pg_class c WHERE c.oid = tbl) IS NOT TRUE THEN
    RAISE EXCEPTION 'org_of: only tables of schema public' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF row_id IS NULL THEN RETURN NULL; END IF;
  IF tbl = 'public.agents'::regclass THEN
    SELECT p.org_id INTO o FROM public.agents a JOIN public.parties p ON p.id = a.owner_party_id WHERE a.id = row_id;
  ELSE
    EXECUTE format('SELECT org_id FROM %s WHERE id = $1', tbl) INTO o USING row_id;
  END IF;
  RETURN o;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION org_of(regclass, uuid) FROM PUBLIC;
