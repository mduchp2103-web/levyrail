-- Issue #208 (found by the independent review of 0025). Every SECURITY DEFINER function so far
-- pinned `search_path = pg_catalog, public`. When pg_temp is not listed, PostgreSQL searches it
-- FIRST for relations, and the runtime role may create temporary objects: a temp table or view
-- named like a real table was read or written by these functions instead of the real one, and
-- its triggers and view functions ran as the function's owner (DDL, RLS bypass).
-- Each SECURITY DEFINER function of schema public now lists pg_temp last, where it is searched
-- only after the real schemas. The list is taken from pg_proc so that none is missed; functions
-- that already end with pg_temp (0025) are left alone. Function bodies are not changed.
DO $$
DECLARE
  f record;
  current_path text;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure AS sig,
           (SELECT substring(c FROM '^search_path=(.*)$') FROM unnest(p.proconfig) c
            WHERE c LIKE 'search_path=%') AS path
    FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef
  LOOP
    current_path := coalesce(f.path, 'pg_catalog, public');
    IF current_path !~ '(^|,\s*)pg_temp\s*$' THEN
      IF current_path ~ 'pg_temp' THEN
        RAISE EXCEPTION 'function % lists pg_temp before another schema: %', f.sig, current_path;
      END IF;
      EXECUTE format('ALTER FUNCTION %s SET search_path = %s, pg_temp', f.sig, current_path);
    END IF;
  END LOOP;
END
$$;
