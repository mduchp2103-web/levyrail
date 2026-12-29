-- Hand-written, except the index. #2646, ADR-034 §3.3: a confirmation request keeps the client's
-- address and its link's hash only for a time after the link's own expiry. The request itself, the
-- confirmation, its signature and its events stay as they are: none of them reads the address.
-- The time is counted from `expires_at` (7 days after the request), which every row has: a link
-- that nobody uses is never closed by anything else, so the sweep closes it as `expired`.
CREATE INDEX "confirmation_requests_retire_idx" ON "confirmation_requests" USING btree ("expires_at") WHERE "confirmation_requests"."email" IS NOT NULL OR "confirmation_requests"."token_hash" IS NOT NULL;
--> statement-breakpoint
-- HELD: the number of days is a maintainer decision. It stands here and nowhere else.
CREATE FUNCTION confirmation_address_retention() RETURNS interval
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$ SELECT interval '30 days' $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION confirmation_requests_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  erasing boolean;
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'confirmation_requests: a request is never deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NOT public.verification_writer_is_owner('public.confirmation_requests'::regclass) THEN
    RAISE EXCEPTION 'confirmation_requests: written by the confirmation functions only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'open' OR NEW.token_hash IS NOT NULL OR NEW.email IS NULL THEN
      RAISE EXCEPTION 'confirmation_requests: a new request is open, has an address and no link yet'
        USING ERRCODE = 'check_violation';
    END IF;
    -- the database's clock, and 7 days (§3.2)
    NEW.created_at := pg_catalog.clock_timestamp();
    NEW.expires_at := NEW.created_at + interval '7 days';
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.org_id, NEW.action_id, NEW.verification_id, NEW.receipt_version,
      NEW.requested_by_user_id, NEW.email_checked_at, NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM
     (OLD.id, OLD.org_id, OLD.action_id, OLD.verification_id, OLD.receipt_version,
      OLD.requested_by_user_id, OLD.email_checked_at, OLD.created_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'confirmation_requests: what a request is about never changes'
      USING ERRCODE = 'restrict_violation';
  END IF;
  erasing := coalesce(pg_catalog.current_setting('levyrail.erasure', true) = 'on', false)
             AND EXISTS (SELECT 1 FROM public.org_content_erasures e WHERE e.org_id = OLD.org_id);
  IF erasing AND NEW.email IS NULL AND NEW.token_hash IS NULL
     AND NEW.status = (CASE WHEN OLD.status = 'open' THEN 'voided' ELSE OLD.status END) THEN
    RETURN NEW;
  END IF;
  -- the retention sweep: only a request whose time is long over, only its address and its link's hash,
  -- and an unused one is marked expired. The setting is no secret; the conditions are the rule.
  IF coalesce(pg_catalog.current_setting('levyrail.retention', true) = 'on', false)
     AND OLD.expires_at < pg_catalog.clock_timestamp() - public.confirmation_address_retention()
     AND NEW.email IS NULL AND NEW.token_hash IS NULL
     AND NEW.status = (CASE WHEN OLD.status = 'open' THEN 'expired' ELSE OLD.status END)
     AND (OLD.status = 'open' OR NEW.closed_at = OLD.closed_at) THEN
    RETURN NEW;
  END IF;
  IF NEW.email IS DISTINCT FROM OLD.email OR OLD.status <> 'open'
     OR (NEW.token_hash IS NULL AND OLD.token_hash IS NOT NULL) THEN
    RAISE EXCEPTION 'confirmation_requests: a closed request, and its address, never change'
      USING ERRCODE = 'restrict_violation';
  END IF;
  -- `used` comes with its confirmation (rule 3), `expired` with its time. A link's hash may be
  -- replaced while the request is open: a send that provably failed is retried with a new token.
  IF NEW.status = 'used' AND NOT EXISTS (SELECT 1 FROM public.receipt_confirmations c WHERE c.request_id = NEW.id)
     OR NEW.status = 'expired' AND NEW.expires_at > pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'confirmation_requests: used needs its confirmation, expired its time'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> 'open' THEN
    NEW.closed_at := pg_catalog.clock_timestamp();
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- The sweep, called by auth_housekeeping() (hourly, in the worker). It never waits: a request in use
-- and an org whose erasure is running are passed over, and the next run takes them. A share of the
-- org's hold row keeps an erasure from starting on the same rows in between (0064).
-- An error here fails the whole housekeeping run, as an error in any of its other sweeps does: the
-- worker logs it and the next hour tries again.
CREATE FUNCTION confirmation_requests_retire() RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  t timestamptz := pg_catalog.clock_timestamp();
  was text := coalesce(pg_catalog.current_setting('levyrail.retention', true), '');
BEGIN
  PERFORM pg_catalog.set_config('levyrail.retention', 'on', true);
  WITH old AS MATERIALIZED (
    SELECT q.id, q.status FROM public.confirmation_requests q
      JOIN public.erasure_holds h ON h.org_id = q.org_id AND NOT h.erased
     WHERE q.expires_at < t - public.confirmation_address_retention()
       AND (q.email IS NOT NULL OR q.token_hash IS NOT NULL)
     ORDER BY q.expires_at LIMIT 10000 FOR UPDATE OF q SKIP LOCKED FOR SHARE OF h SKIP LOCKED
  ), done AS (
    UPDATE public.confirmation_requests q
       SET email = NULL, token_hash = NULL, closed_at = coalesce(q.closed_at, t),
           status = CASE WHEN q.status = 'open' THEN 'expired' ELSE q.status END
      FROM old WHERE q.id = old.id
    RETURNING q.id, q.org_id, old.status AS before
  )
  INSERT INTO public.confirmation_events (id, org_id, type, request_id, occurred_at)
    SELECT pg_catalog.gen_random_uuid(), d.org_id, 'confirmation.request_expired', d.id, t
      FROM done d WHERE d.before = 'open';
  PERFORM pg_catalog.set_config('levyrail.retention', was, true);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION confirmation_address_retention(), confirmation_requests_retire() FROM PUBLIC;
--> statement-breakpoint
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

  RETURN QUERY SELECT n_tokens, n_buckets, n_sessions, n_events, n_flows, n_codes, n_checks;
END

$$;
