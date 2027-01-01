CREATE INDEX "sessions_person_idx" ON "sessions" USING btree ("person_id","created_at");
--> statement-breakpoint
-- ADR-005 §20 (R7-6): a ceiling on the sign-in mails of one UTC day, as three steps of one count. The
-- body is that of 0207 with the ceiling added; `p_mail_per_day` null means no ceiling. `mails_today`
-- is the day's count after this mail, or at its refusal; null when nothing was counted. The earlier
-- six-argument function keeps its signature and calls this one without a ceiling.
CREATE FUNCTION create_magic_link_capped(p_email text, p_token_hash text, p_ip_hmac text, p_ttl interval,
  p_max_live integer, p_code_hmac bytea, p_mail_per_day integer)
RETURNS TABLE (created boolean, mails_today integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  SET lock_timeout = '2s' AS $$
#variable_conflict use_column
DECLARE
  t timestamptz;
  live integer;
  last_hour integer;
  last_day integer;
  all_live integer;
  all_hour integer;
  all_day integer;
  tries integer := 0;
  v_person uuid;
  v_step integer;
  v_sent integer;
  v_seen integer;
  c_bucket CONSTANT text := 'sign_in_mail:' || repeat('0', 64);
BEGIN
  IF p_email IS NULL OR p_token_hash IS NULL OR p_ip_hmac IS NULL OR p_ttl IS NULL OR p_max_live IS NULL
     OR p_max_live < 1 OR p_ttl <= interval '0' OR p_ttl > interval '1 hour'
     OR (p_code_hmac IS NOT NULL AND octet_length(p_code_hmac) <> 32) OR p_mail_per_day < 1 THEN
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
  -- ADR-005 §15 (F13-26): the three caps of one asker count that asker's own tokens (same
  -- ip_hmac); the e-mail-wide bound (9 live, 9 an hour, 30 a day) counts every asker together.
  SELECT count(*) FILTER (WHERE m.ip_hmac = p_ip_hmac AND m.consumed_at IS NULL AND m.expires_at > t),
         count(*) FILTER (WHERE m.ip_hmac = p_ip_hmac AND m.created_at > t - interval '1 hour'),
         count(*) FILTER (WHERE m.ip_hmac = p_ip_hmac),
         count(*) FILTER (WHERE m.consumed_at IS NULL AND m.expires_at > t),
         count(*) FILTER (WHERE m.created_at > t - interval '1 hour'),
         count(*)
    INTO live, last_hour, last_day, all_live, all_hour, all_day
    FROM public.magic_link_tokens m
    WHERE m.email = p_email AND m.created_at > t - interval '24 hours'
      AND m.identity_provider IS NULL;
  IF live >= p_max_live OR last_hour >= 3 OR last_day >= 10
     OR all_live >= 3 * p_max_live OR all_hour >= 9 OR all_day >= 30 THEN
    RETURN QUERY SELECT false, NULL::integer;
    RETURN;
  END IF;
  -- ADR-005 §20: one count of the day's sign-in mails (UTC), and the step it may reach for who asks.
  -- After every other refusal, and before anything is voided or written. The row is locked until the
  -- commit, so requests at the same moment cannot pass a step together.
  IF p_mail_per_day IS NOT NULL THEN
    SELECT p.id INTO v_person FROM public.people p WHERE p.email = p_email AND p.deleted_at IS NULL;
    v_step := CASE
      WHEN v_person IS NULL THEN p_mail_per_day::bigint * 50 / 100
      WHEN EXISTS (SELECT 1 FROM public.sessions s
                    WHERE s.person_id = v_person AND s.created_at > t - interval '30 days'
                      AND s.ip_hmac = p_ip_hmac) THEN p_mail_per_day
      ELSE p_mail_per_day::bigint * 80 / 100
    END;
    -- Read first: once a step is reached, a refusal never waits for the row nor locks it. The count
    -- only rises within a day, so what is at the step stays there.
    SELECT b.count INTO v_seen FROM public.rate_limit_buckets b
      WHERE b.bucket = c_bucket AND b.window_seconds = 86400
        AND b.window_start = date_trunc('day', t, 'UTC');
    IF coalesce(v_seen, 0) >= v_step THEN
      RETURN QUERY SELECT false, coalesce(v_seen, 0);
      RETURN;
    END IF;
    -- The address' rows that are voided below, before the day's row: a wait for a code's verify is
    -- then this address' own, never everybody's.
    PERFORM 1 FROM public.magic_link_tokens m
      WHERE m.email = p_email AND m.ip_hmac = p_ip_hmac AND m.code_hmac IS NOT NULL
      ORDER BY m.id FOR UPDATE;
    INSERT INTO public.rate_limit_buckets AS b (bucket, window_seconds, window_start, count)
      VALUES (c_bucket, 86400, date_trunc('day', t, 'UTC'), 1)
      ON CONFLICT (bucket, window_seconds, window_start) DO UPDATE SET count = b.count + 1
        WHERE b.count < v_step
      RETURNING b.count INTO v_sent;
    IF v_sent IS NULL THEN
      RETURN QUERY SELECT false, coalesce((SELECT b.count FROM public.rate_limit_buckets b
        WHERE b.bucket = c_bucket AND b.window_seconds = 86400
          AND b.window_start = date_trunc('day', t, 'UTC')), 0);
      RETURN;
    END IF;
  END IF;
  -- ADR-005b §2.1: one code per address and asker. Live or not, the
  -- same asker's earlier code goes; another asker's code is left alone.
  UPDATE public.magic_link_tokens m SET code_hmac = NULL
    WHERE m.email = p_email AND m.ip_hmac = p_ip_hmac AND m.code_hmac IS NOT NULL;
  INSERT INTO public.magic_link_tokens (id, email, token_hash, ip_hmac, created_at, expires_at, code_hmac)
    VALUES (gen_random_uuid(), p_email, p_token_hash, p_ip_hmac, t, t + p_ttl, p_code_hmac);
  RETURN QUERY SELECT true, v_sent;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION create_magic_link(p_email text, p_token_hash text, p_ip_hmac text, p_ttl interval,
  p_max_live integer, p_code_hmac bytea)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT c.created FROM public.create_magic_link_capped(p_email, p_token_hash, p_ip_hmac, p_ttl, p_max_live,
    p_code_hmac, NULL::integer) c
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION create_magic_link_capped(text, text, text, interval, integer, bytea, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION create_magic_link_capped(text, text, text, interval, integer, bytea, integer) TO levyrail_auth;
--> statement-breakpoint
-- The day's count is written by the function above only: `rate_limit_hit` refuses its name, as `signup:`.
-- The rest of the body is that of 0198.
CREATE OR REPLACE FUNCTION rate_limit_hit(p_bucket text, p_window_seconds integer, p_max integer)
RETURNS TABLE(allowed boolean, max_hits integer, remaining integer, reset_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  t timestamptz := clock_timestamp();
  w timestamptz;
  n integer;
BEGIN
  IF p_bucket IS NULL OR p_window_seconds IS NULL OR p_max IS NULL
     OR p_window_seconds < 1 OR p_window_seconds > 86400 OR p_max < 1
     OR p_bucket LIKE 'signup:%' OR p_bucket LIKE 'sign\_in\_mail:%' OR p_bucket ~ '^public_check_(all|site|host):' THEN
    RAISE EXCEPTION 'rate_limit_hit: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  w := to_timestamp(floor(extract(epoch FROM t) / p_window_seconds) * p_window_seconds);
  INSERT INTO public.rate_limit_buckets AS b (bucket, window_seconds, window_start, count)
    VALUES (p_bucket, p_window_seconds, w, 1)
    ON CONFLICT (bucket, window_seconds, window_start)
      DO UPDATE SET count = CASE WHEN b.count < 2147483647 THEN b.count + 1 ELSE b.count END
    RETURNING b.count INTO n;
  RETURN QUERY SELECT n <= p_max, p_max, greatest(p_max - n, 0),
                      w + make_interval(secs => p_window_seconds);
END
$$;
