-- ADR-011 §2.1: "oauth_flows rows are deleted 24 hours after expiry (the retention job of ADR-005
-- §2.8)". The job of 0049 did not know the table, so every sign-in, connect and Slack-install
-- start left its row (a state hash and an IP HMAC) for ever. auth_housekeeping() now deletes them
-- too and returns a fifth count.
--
-- A return type cannot change under CREATE OR REPLACE: the function is dropped and created again
-- in this one transaction, with the grants of 0049. Its name and arguments stay. A worker of the
-- previous release reads the row by column name and ignores the new column.
-- The body is that of 0049 with the last block added:
--   oauth_flows         24 hours after expires_at
-- No table changes; the delete takes row locks on expired rows only (SKIP LOCKED, 10 000 a call).
DROP FUNCTION auth_housekeeping();
--> statement-breakpoint
CREATE FUNCTION auth_housekeeping()
RETURNS TABLE (magic_link_tokens bigint, rate_limit_buckets bigint, sessions bigint, auth_events bigint,
  oauth_flows bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  t timestamptz := pg_catalog.clock_timestamp();
  n_tokens bigint;
  n_buckets bigint;
  n_sessions bigint;
  n_events bigint;
  n_flows bigint;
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

  -- Every purpose (login, connect, slack_install), consumed or not: a state lives ten minutes.
  WITH old AS (
    SELECT f.id FROM public.oauth_flows f
    WHERE f.expires_at < t - interval '24 hours'
    ORDER BY f.expires_at LIMIT 10000 FOR UPDATE SKIP LOCKED
  ), gone AS (
    DELETE FROM public.oauth_flows f USING old WHERE f.id = old.id RETURNING 1
  ) SELECT count(*) INTO n_flows FROM gone;

  RETURN QUERY SELECT n_tokens, n_buckets, n_sessions, n_events, n_flows;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION auth_housekeeping() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION auth_housekeeping() TO levyrail_app;
