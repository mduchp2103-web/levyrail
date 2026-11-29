-- LEV-005 §1.4/§1.6, need-migration issue #192 (C2): what `/ready` and the worker need.
-- No tenant data here: neither object has an org_id, and neither is reachable by the runtime role
-- except through the three SECURITY DEFINER functions below.
CREATE TABLE "worker_heartbeats" (
	"worker_id" text PRIMARY KEY NOT NULL,
	"release_sha" text NOT NULL,
	"seen_at" timestamp with time zone NOT NULL,
	CONSTRAINT "worker_heartbeats_worker_id_format" CHECK ("worker_heartbeats"."worker_id" ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
	CONSTRAINT "worker_heartbeats_release_sha_format" CHECK ("worker_heartbeats"."release_sha" = 'dev' OR "worker_heartbeats"."release_sha" ~ '^[0-9a-f]{7,40}$')
);
--> statement-breakpoint
-- No grant to levyrail_app: no SELECT, INSERT, UPDATE or DELETE on the table.
REVOKE ALL ON "worker_heartbeats" FROM PUBLIC;
--> statement-breakpoint
-- The newest applied migration, so `/ready` can compare it with the build's last migration hash.
-- The runtime role gets nothing else from schema `drizzle` (no USAGE on it). plpgsql, so the
-- table is looked up when the function runs, not when the migration creates it.
CREATE FUNCTION levyrail_schema_version() RETURNS TABLE(hash text, created_at bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RETURN QUERY
    SELECT m.hash::text, m.created_at::bigint
    FROM drizzle.__drizzle_migrations m
    ORDER BY m.created_at DESC, m.id DESC LIMIT 1;
END
$$;
--> statement-breakpoint
-- search_path of the two functions below ends with pg_temp and the table is schema-qualified.
-- Without that, pg_temp is searched FIRST for relations: the runtime role (which may create
-- temporary objects) could put a temp table or view named worker_heartbeats in front of the real
-- one and have these SECURITY DEFINER functions read it, or run its triggers and view functions
-- as the owner (independent review of 0025). levyrail_schema_version() names its table with the
-- schema and lists pg_temp last as well.
--
-- One row per worker process, overwritten on every poll. The database clock stamps it; the caller
-- cannot choose seen_at. Rows not seen for 7 days are removed on the way. worker_id is chosen by
-- the caller, so the number of rows is bounded only by that pruning and by trust in the caller.
CREATE INDEX "worker_heartbeats_seen_at_idx" ON "worker_heartbeats" USING btree ("seen_at");
--> statement-breakpoint
CREATE FUNCTION worker_heartbeat(p_worker_id text, p_release_sha text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  INSERT INTO public.worker_heartbeats AS h (worker_id, release_sha, seen_at)
    VALUES (p_worker_id, p_release_sha, clock_timestamp())
    ON CONFLICT (worker_id) DO UPDATE
      SET seen_at = excluded.seen_at, release_sha = excluded.release_sha;
  DELETE FROM public.worker_heartbeats h WHERE h.seen_at < clock_timestamp() - interval '7 days';
END
$$;
--> statement-breakpoint
-- age_ms is measured on the database clock, so the reader does not depend on its own clock or on
-- how a timestamp is rendered.
CREATE FUNCTION latest_worker_heartbeat()
RETURNS TABLE(worker_id text, release_sha text, seen_at timestamptz, age_ms bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT h.worker_id, h.release_sha, h.seen_at,
         greatest(0, floor(extract(epoch FROM clock_timestamp() - h.seen_at) * 1000))::bigint
  FROM public.worker_heartbeats h
  ORDER BY h.seen_at DESC, h.worker_id LIMIT 1
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION levyrail_schema_version(), worker_heartbeat(text, text), latest_worker_heartbeat() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION levyrail_schema_version(), worker_heartbeat(text, text), latest_worker_heartbeat() TO levyrail_app;
