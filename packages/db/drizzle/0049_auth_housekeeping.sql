-- LEV-006 (ADR-005 §2.8, issue #191 item 12, docs/lev-006/spec-auth-housekeeping.md): the only
-- delete path on magic_link_tokens, rate_limit_buckets, sessions and auth_events. No role gains
-- DELETE on any of them; the runtime role runs one function that deletes what the retention says
-- and nothing else. Times come from the database clock, never from the caller.
--
-- auth_events stays append-only. Its row trigger now lets one thing through: the DELETE of an
-- event older than 90 days. The rule is in the row, not in a setting a session could switch, so
-- a younger event cannot be deleted by anyone, the owner and the function below included.
--
-- Every limit is written in hours: "90 days" and "1 day" are calendar days of the session's time
-- zone, which a caller can set; 2160 hours and 24 hours are the same in every zone.
CREATE FUNCTION auth_events_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' AND OLD.occurred_at < pg_catalog.clock_timestamp() - interval '2160 hours' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'table % is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION auth_events_guard() FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER auth_events_append_only BEFORE UPDATE OR DELETE ON "auth_events"
  FOR EACH ROW EXECUTE FUNCTION auth_events_guard();
--> statement-breakpoint
-- One call deletes at most 10 000 rows of each table, oldest first, and skips rows another call
-- holds, so it never waits and never holds its locks for long; the next call takes the rest.
-- It returns four counts: no tenant, no address. Global by design (the retention is the same for
-- every org); it runs as its owner, whom no tenant policy binds.
--   magic_link_tokens   24 hours after expires_at
--   rate_limit_buckets  1 day after the end of the window
--   sessions            90 days after the session ended (revoked, or expired if that came first)
--   auth_events         90 days after occurred_at
CREATE FUNCTION auth_housekeeping()
RETURNS TABLE (magic_link_tokens bigint, rate_limit_buckets bigint, sessions bigint, auth_events bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  t timestamptz := pg_catalog.clock_timestamp();
  n_tokens bigint;
  n_buckets bigint;
  n_sessions bigint;
  n_events bigint;
BEGIN
  WITH old AS (
    SELECT m.id FROM public.magic_link_tokens m
    WHERE m.expires_at < t - interval '24 hours'
    ORDER BY m.expires_at LIMIT 10000 FOR UPDATE SKIP LOCKED
  ), gone AS (
    DELETE FROM public.magic_link_tokens m USING old WHERE m.id = old.id RETURNING 1
  ) SELECT count(*) INTO n_tokens FROM gone;

  -- No window is longer than a day (CHECK of 0029): the first condition is the index's, the
  -- second is the rule.
  WITH old AS (
    SELECT b.bucket, b.window_seconds, b.window_start FROM public.rate_limit_buckets b
    WHERE b.window_start < t - interval '24 hours'
      AND b.window_start + pg_catalog.make_interval(secs => b.window_seconds) < t - interval '24 hours'
    ORDER BY b.window_start LIMIT 10000 FOR UPDATE SKIP LOCKED
  ), gone AS (
    DELETE FROM public.rate_limit_buckets b USING old
    WHERE b.bucket = old.bucket AND b.window_seconds = old.window_seconds
      AND b.window_start = old.window_start
    RETURNING 1
  ) SELECT count(*) INTO n_buckets FROM gone;

  WITH old AS (
    SELECT s.id FROM public.sessions s
    WHERE least(s.expires_at, coalesce(s.revoked_at, s.expires_at)) < t - interval '2160 hours'
    ORDER BY s.expires_at LIMIT 10000 FOR UPDATE SKIP LOCKED
  ), gone AS (
    DELETE FROM public.sessions s USING old WHERE s.id = old.id RETURNING 1
  ) SELECT count(*) INTO n_sessions FROM gone;

  WITH old AS (
    SELECT e.id FROM public.auth_events e
    WHERE e.occurred_at < t - interval '2160 hours'
    ORDER BY e.occurred_at LIMIT 10000 FOR UPDATE SKIP LOCKED
  ), gone AS (
    DELETE FROM public.auth_events e USING old WHERE e.id = old.id RETURNING 1
  ) SELECT count(*) INTO n_events FROM gone;

  RETURN QUERY SELECT n_tokens, n_buckets, n_sessions, n_events;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION auth_housekeeping() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION auth_housekeeping() TO levyrail_app;
