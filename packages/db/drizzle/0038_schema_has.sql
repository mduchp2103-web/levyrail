-- Issue #292 (for /ready, #273 and #279): whether one migration hash was applied to this
-- database. `/ready` accepts a database that is ahead of the build only when the build's own
-- newest migration is in its history; "a later row exists" alone would also be true for a
-- database of another history, where the build's migration would never run.
-- The caller learns one bit about a hash it already holds. Like levyrail_schema_version() (0025)
-- it gives the runtime role nothing else of schema drizzle; plpgsql, so the table is looked up
-- when the function runs. Anything that is not 64 lowercase hex characters is false, not an error.
-- search_path: the full house form with pg_temp last (0026); the table is named with its schema.
CREATE FUNCTION levyrail_schema_has(p_hash text) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF p_hash IS NULL OR p_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN false;
  END IF;
  RETURN EXISTS (SELECT 1 FROM drizzle.__drizzle_migrations m WHERE m.hash = p_hash);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION levyrail_schema_has(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION levyrail_schema_has(text) TO levyrail_app;
