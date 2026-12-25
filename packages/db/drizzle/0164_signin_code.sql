CREATE TABLE "sign_in_code_wrong" (
	"address_hmac" text NOT NULL,
	"day" date NOT NULL,
	"wrong" smallint NOT NULL,
	CONSTRAINT "sign_in_code_wrong_address_hmac_day_pk" PRIMARY KEY("address_hmac","day"),
	CONSTRAINT "sign_in_code_wrong_address_hmac_sha256" CHECK ("sign_in_code_wrong"."address_hmac" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "sign_in_code_wrong_count" CHECK ("sign_in_code_wrong"."wrong" BETWEEN 1 AND 10)
);
--> statement-breakpoint
ALTER TABLE "magic_link_tokens" ADD COLUMN "code_hmac" "bytea";--> statement-breakpoint
ALTER TABLE "magic_link_tokens" ADD COLUMN "code_attempts" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "magic_link_tokens_one_code" ON "magic_link_tokens" USING btree ("email") WHERE "magic_link_tokens"."code_hmac" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "magic_link_tokens" ADD CONSTRAINT "magic_link_tokens_code" CHECK ("magic_link_tokens"."code_attempts" BETWEEN 0 AND 5 AND ("magic_link_tokens"."code_hmac" IS NULL OR (octet_length("magic_link_tokens"."code_hmac") = 32 AND "magic_link_tokens"."identity_provider" IS NULL)));
--> statement-breakpoint
-- ADR-005b §2.1, §2.2, §4 (a six-digit sign-in code next to the magic link). Above this line: what
-- drizzle generated from schema.ts. Below: privileges and functions.
-- * The API derives the key (HKDF of the session secret), computes code_hmac and the address HMAC;
--   the database only stores and compares them. No digit reaches the database.
-- * sign_in_code_wrong: row-level security on, no policy, no grant to any runtime role (as
--   chat_link_throttle, 0074): only verify_sign_in_code writes it, auth_housekeeping deletes it.
-- * create_magic_link gains p_code_hmac as a new overload (the five-argument form stays, for the
--   API that does not send a code yet, and calls the new one with no code). Under the address lock,
--   in the transaction that inserts the new token, every earlier code of the address is voided; a
--   throttled request returns before that, so it voids nothing.
-- * verify_sign_in_code: the one UPDATE of §2.2 compares, counts and voids under the row lock; a
--   correct code then signs in through sign_in_with_magic_link (0072) in the same transaction,
--   which consumes the token with its own statement on the row already locked here, provisions,
--   and creates the session (locked account LRS02 and sign-up throttle LRS01 as for the link:
--   everything rolls back and the code stays usable). Every refusal is no row. The daily budget is
--   keyed only by the p_address_hmac the route passes; the database cannot check it against the
--   address, so the route must always pass keyedHash(ipHashKey, "email", normalisedAddress) for
--   the same normalised address (route condition, ADR-005b §4.1 point 1).
REVOKE ALL ON "sign_in_code_wrong" FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "sign_in_code_wrong" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE FUNCTION create_magic_link(p_email text, p_token_hash text, p_ip_hmac text, p_ttl interval,
  p_max_live integer, p_code_hmac bytea)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  t timestamptz;
  live integer;
  last_hour integer;
  last_day integer;
  tries integer := 0;
BEGIN
  IF p_email IS NULL OR p_token_hash IS NULL OR p_ip_hmac IS NULL OR p_ttl IS NULL OR p_max_live IS NULL
     OR p_max_live < 1 OR p_ttl <= interval '0' OR p_ttl > interval '1 hour'
     OR (p_code_hmac IS NOT NULL AND octet_length(p_code_hmac) <> 32) THEN
    RAISE EXCEPTION 'create_magic_link: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION 'create_magic_link: call it in a READ COMMITTED transaction'
      USING ERRCODE = 'feature_not_supported';
  END IF;
  WHILE NOT pg_try_advisory_xact_lock(hashtextextended('magic_link:' || p_email, 0)) LOOP
    tries := tries + 1;
    IF tries > 40 THEN
      RAISE EXCEPTION 'magic_link_busy' USING ERRCODE = 'lock_not_available';
    END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  t := clock_timestamp();
  SELECT count(*) FILTER (WHERE m.consumed_at IS NULL AND m.expires_at > t),
         count(*) FILTER (WHERE m.created_at > t - interval '1 hour'),
         count(*)
    INTO live, last_hour, last_day
    FROM public.magic_link_tokens m
    WHERE m.email = p_email AND m.created_at > t - interval '24 hours'
      AND m.identity_provider IS NULL;
  IF live >= p_max_live OR last_hour >= 3 OR last_day >= 10 THEN
    RETURN false;
  END IF;
  -- ADR-005b §2.1: one code per address. Live or not, an earlier code goes (a dead one is
  -- unusable anyway; voiding it too keeps the unique index of 0164 simple).
  UPDATE public.magic_link_tokens m SET code_hmac = NULL
    WHERE m.email = p_email AND m.code_hmac IS NOT NULL;
  INSERT INTO public.magic_link_tokens (id, email, token_hash, ip_hmac, created_at, expires_at, code_hmac)
    VALUES (gen_random_uuid(), p_email, p_token_hash, p_ip_hmac, t, t + p_ttl, p_code_hmac);
  RETURN true;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION create_magic_link(p_email text, p_token_hash text, p_ip_hmac text, p_ttl interval, p_max_live integer)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT public.create_magic_link(p_email, p_token_hash, p_ip_hmac, p_ttl, p_max_live, NULL::bytea)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION create_magic_link(text, text, text, interval, integer, bytea) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION create_magic_link(text, text, text, interval, integer, bytea) TO levyrail_auth;
--> statement-breakpoint
CREATE FUNCTION verify_sign_in_code(
  p_email text,
  p_code_hmac bytea,
  p_address_hmac text,
  p_session_secret_hash text,
  p_ip_hmac text,
  p_session_ttl interval,
  p_signups_per_ip_day integer,
  p_budget_limit_micros numeric,
  p_budget_currency text
) RETURNS TABLE(session_id uuid, org_id uuid, user_id uuid, person_id uuid, created boolean,
                expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  t timestamptz;
  d date;
  v_wrong integer;
  v_token text;
  v_left bytea;
  v_tries smallint;
  v_same boolean;
  v_tries_lock integer := 0;
  -- §2.2: compared when there is nothing to compare with, so that no row costs one compare too.
  -- Kept on purpose: PL/pgSQL evaluates every assignment (p_code_hmac is a parameter, so the
  -- comparison cannot be folded away), 32 bytes against 32 bytes, as the UPDATE's own compare.
  -- The result is never read and changes nothing.
  c_dummy CONSTANT bytea := '\x0000000000000000000000000000000000000000000000000000000000000000';
  c_wrong_per_day CONSTANT integer := 10;
BEGIN
  IF (p_email IS NOT NULL AND octet_length(p_code_hmac) = 32 AND p_address_hmac ~ '^[0-9a-f]{64}$'
      AND p_session_secret_hash ~ '^[0-9a-f]{64}$' AND p_ip_hmac ~ '^[0-9a-f]{64}$'
      AND p_session_ttl > interval '0' AND p_session_ttl <= interval '8 hours'
      AND p_signups_per_ip_day BETWEEN 0 AND 100000
      AND p_budget_limit_micros >= 0 AND p_budget_limit_micros = trunc(p_budget_limit_micros)
      AND p_budget_limit_micros <= 9223372036854775807
      AND p_budget_currency ~ '^[A-Z]{3}$') IS NOT TRUE THEN
    RAISE EXCEPTION 'verify_sign_in_code: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'verify_sign_in_code: run it in READ COMMITTED'
      USING ERRCODE = 'feature_not_supported';
  END IF;

  -- The address' code attempts run one at a time, so the daily count is read and written without
  -- a race (parallel guesses queue here, then on the row). Keyed on the address HMAC, the key of
  -- the daily count. The wait is bounded as in create_magic_link (40 tries, 50 ms apart): a call
  -- that cannot have the lock in time gets the same empty answer and counts nothing.
  WHILE NOT pg_try_advisory_xact_lock(hashtextextended('sign_in_code:' || p_address_hmac, 0)) LOOP
    v_tries_lock := v_tries_lock + 1;
    IF v_tries_lock > 40 THEN
      v_same := p_code_hmac = c_dummy;
      RETURN;
    END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  t := clock_timestamp();
  d := (timezone('UTC', t))::date;
  SELECT w.wrong INTO v_wrong FROM public.sign_in_code_wrong w
    WHERE w.address_hmac = p_address_hmac AND w.day = d;
  IF coalesce(v_wrong, 0) >= c_wrong_per_day THEN
    v_same := p_code_hmac = c_dummy;
    RETURN;
  END IF;

  -- §2.2, the one statement: a wrong code counts, the fifth voids it, a right one is taken.
  UPDATE public.magic_link_tokens m
    SET code_attempts = m.code_attempts + (m.code_hmac IS DISTINCT FROM p_code_hmac)::int,
        code_hmac = CASE WHEN m.code_hmac = p_code_hmac OR m.code_attempts + 1 >= 5 THEN NULL
                         ELSE m.code_hmac END
    WHERE m.email = p_email AND m.consumed_at IS NULL AND m.expires_at > t
      AND m.code_hmac IS NOT NULL AND m.code_attempts < 5 AND m.identity_provider IS NULL
    RETURNING m.token_hash, m.code_hmac, m.code_attempts INTO v_token, v_left, v_tries;
  IF v_token IS NULL THEN
    v_same := p_code_hmac = c_dummy;
    RETURN;
  END IF;
  -- Right: the code is gone and fewer than five tries were wrong. Wrong: either it is still
  -- there, or this was the fifth wrong try.
  IF v_left IS NOT NULL OR v_tries >= 5 THEN
    INSERT INTO public.sign_in_code_wrong AS w (address_hmac, day, wrong)
      VALUES (p_address_hmac, d, 1)
      ON CONFLICT (address_hmac, day) DO UPDATE SET wrong = least(w.wrong + 1, c_wrong_per_day);
    RETURN;
  END IF;
  -- The link's own sign-in, in this transaction, on the row this statement holds locked.
  RETURN QUERY SELECT s.session_id, s.org_id, s.user_id, s.person_id, s.created, s.expires_at
    FROM public.sign_in_with_magic_link(v_token, p_session_secret_hash, p_ip_hmac, p_session_ttl,
           p_signups_per_ip_day, p_budget_limit_micros, p_budget_currency, NULL) s;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION verify_sign_in_code(text, bytea, text, text, text, interval, integer, numeric, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION verify_sign_in_code(text, bytea, text, text, text, interval, integer, numeric, text) TO levyrail_auth;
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

  -- 0164 (ADR-005b §4): a day's wrong-code counts have no reader once the day is over. Not
  -- counted, as the WooCommerce sweep: the answer's columns stay as in 0099.
  DELETE FROM public.sign_in_code_wrong w
    WHERE w.day < (pg_catalog.timezone('UTC', t))::date;

  -- A WooCommerce store's pending key (0143) lives ten minutes: older ones go with their flows.
  -- Not counted: the answer's columns stay as in 0099.
  PERFORM public.woocommerce_purge_pending();

  RETURN QUERY SELECT n_tokens, n_buckets, n_sessions, n_events, n_flows, n_codes, n_checks;
END

$$;
