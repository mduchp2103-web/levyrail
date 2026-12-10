-- ADR-005 §2.8 (as amended in #1189): two more short-lived tables are deleted by the retention job.
--   chat_link_codes   every row 24 hours after expires_at, used or not
--   email_checks      rows that were never used (used_at IS NULL) 24 hours after expires_at;
--                     a used row is the lasting proof that the address was confirmed and stays
-- Until now only the erasure of an account deleted them. The counters of start_email_check (an
-- hour, a day, by created_at) and of start_chat_link (open codes) never read a row that old:
-- a check expires at most 24 hours after it was created, a code at most ten minutes.
--
-- The two indexes serve the sweep. auth_housekeeping() is dropped and created again (a return
-- type cannot change under CREATE OR REPLACE) in this one transaction, with the grants of 0049;
-- the body is that of 0098 with the last two blocks added. A worker of the previous release reads
-- the row by column name and ignores the new columns.
CREATE INDEX "chat_link_codes_expires_idx" ON "chat_link_codes" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "email_checks_unused_expires_idx" ON "email_checks" USING btree ("expires_at") WHERE "email_checks"."used_at" IS NULL;
--> statement-breakpoint
DROP FUNCTION auth_housekeeping();
--> statement-breakpoint
CREATE FUNCTION auth_housekeeping()
RETURNS TABLE (magic_link_tokens bigint, rate_limit_buckets bigint, sessions bigint, auth_events bigint,
  oauth_flows bigint, chat_link_codes bigint, email_checks bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  t timestamptz := pg_catalog.clock_timestamp();
  n_tokens bigint;
  n_buckets bigint;
  n_sessions bigint;
  n_events bigint;
  n_flows bigint;
  n_codes bigint;
  n_checks bigint;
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

  -- A link code lives at most ten minutes and works once: used or not, the row has no reader a day
  -- after its expiry.
  WITH old AS (
    SELECT l.id FROM public.chat_link_codes l
    WHERE l.expires_at < t - interval '24 hours'
    ORDER BY l.expires_at LIMIT 10000 FOR UPDATE SKIP LOCKED
  ), gone AS (
    DELETE FROM public.chat_link_codes l USING old WHERE l.id = old.id RETURNING 1
  ) SELECT count(*) INTO n_codes FROM gone;

  -- Only checks that were never used. A used row is the proof set_notification_settings (0075)
  -- reads for every saved e-mail destination: it stays until the erasure of the account. The
  -- second condition on used_at repeats the rule at the delete, in case the row was confirmed
  -- between the two (it cannot be after expiry, but the delete must not depend on that).
  WITH old AS (
    SELECT c.id FROM public.email_checks c
    WHERE c.used_at IS NULL AND c.expires_at < t - interval '24 hours'
    ORDER BY c.expires_at LIMIT 10000 FOR UPDATE SKIP LOCKED
  ), gone AS (
    DELETE FROM public.email_checks c USING old WHERE c.id = old.id AND c.used_at IS NULL RETURNING 1
  ) SELECT count(*) INTO n_checks FROM gone;

  RETURN QUERY SELECT n_tokens, n_buckets, n_sessions, n_events, n_flows, n_codes, n_checks;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION auth_housekeeping() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION auth_housekeeping() TO levyrail_app;
