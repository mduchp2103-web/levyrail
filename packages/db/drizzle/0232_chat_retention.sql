-- Hand-written, except the two indexes. ADR-005 §2.8: how long a chat link and a sent message are kept.
-- * A chat link (`chat_identities`) that was removed, or never confirmed, goes some days after that,
--   with its approval prompts and their messages. A live link stays. Decisions and their events name
--   the person's user, never the chat account, so nothing of the ledger is touched.
-- * A message of the queue (`chat_deliveries`) goes the same number of days after the last moment it
--   could be sent, whatever became of it, with its edit. A row that old is never sent again.
-- * An org whose erasure is under way or done is left to the erasure.
CREATE INDEX "chat_deliveries_expires_idx" ON "chat_deliveries" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "chat_identities_retire_idx" ON "chat_identities" USING btree (coalesce("revoked_at", "linked_at")) WHERE "chat_identities"."state" <> 'live';
--> statement-breakpoint
-- 30 days, in hours as the other limits of the sweep (a day follows the session's time zone). The
-- number stands here and nowhere else.
CREATE FUNCTION chat_retention() RETURNS interval
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$ SELECT interval '720 hours' $$;
--> statement-breakpoint
-- The order of the locks is the one of a press in a chat and of the erasure: link, prompt, message.
CREATE FUNCTION chat_retire() RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  until timestamptz := pg_catalog.clock_timestamp() - public.chat_retention();
  links uuid[];
  prompts uuid[];
BEGIN
  links := ARRAY(
    SELECT i.id FROM public.chat_identities i
      JOIN public.erasure_holds h ON h.org_id = i.org_id AND NOT h.erased
     WHERE i.state <> 'live' AND coalesce(i.revoked_at, i.linked_at) < until
     ORDER BY coalesce(i.revoked_at, i.linked_at) LIMIT 1000
     FOR UPDATE OF i SKIP LOCKED FOR SHARE OF h SKIP LOCKED);
  prompts := ARRAY(
    SELECT p.id FROM public.approval_prompts p WHERE p.identity_id = ANY (links) ORDER BY p.id FOR UPDATE);
  DELETE FROM public.chat_deliveries d WHERE d.prompt_id = ANY (prompts);
  DELETE FROM public.approval_prompts p WHERE p.id = ANY (prompts);
  DELETE FROM public.chat_identities i WHERE i.id = ANY (links);

  WITH old AS (
    SELECT d.id FROM public.chat_deliveries d
      JOIN public.erasure_holds h ON h.org_id = d.org_id AND NOT h.erased
     WHERE d.expires_at < until
     ORDER BY d.expires_at LIMIT 10000
     FOR UPDATE OF d SKIP LOCKED FOR SHARE OF h SKIP LOCKED
  )
  DELETE FROM public.chat_deliveries d USING old WHERE d.id = old.id;
END
$$;
--> statement-breakpoint
-- The latest text (0218) with one step more.
CREATE OR REPLACE FUNCTION auth_housekeeping()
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

  -- 0166 (ADR-005b §4): a day's wrong-code counts have no reader once the day is over. Not
  -- counted, as the WooCommerce sweep: the answer's columns stay as in 0099.
  DELETE FROM public.sign_in_code_wrong w
    WHERE w.day < (pg_catalog.timezone('UTC', t))::date;

  -- A WooCommerce store's pending key (0143) lives ten minutes: older ones go with their flows.
  -- Not counted: the answer's columns stay as in 0099.
  PERFORM public.woocommerce_purge_pending();

  -- The address of a confirmation request, once its retention is over (ADR-034 §3.3). Not counted.
  PERFORM public.confirmation_requests_retire();

  -- Chat links that are over, and old chat messages (ADR-005 §2.8). Not counted.
  PERFORM public.chat_retire();

  RETURN QUERY SELECT n_tokens, n_buckets, n_sessions, n_events, n_flows, n_codes, n_checks;
END

$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION chat_retention(), chat_retire() FROM PUBLIC;
