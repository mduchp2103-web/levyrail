-- ADR-005 §15 (27/12/2026, F13-26): the per-address caps of create_magic_link count the asker's
-- own tokens (same ip_hmac), plus an e-mail-wide bound across askers (3 x p_max_live live, so
-- 9 at the route's 3; 9 an hour; 30 a day). Same signature, grants, answers and lock as 0166; no table change.
CREATE OR REPLACE FUNCTION create_magic_link(p_email text, p_token_hash text, p_ip_hmac text, p_ttl interval,
  p_max_live integer, p_code_hmac bytea)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  t timestamptz;
  live integer;
  last_hour integer;
  last_day integer;
  all_live integer;
  all_hour integer;
  all_day integer;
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
    RETURN false;
  END IF;
  -- ADR-005b §2.1: one code per address. Live or not, an earlier code goes (a dead one is
  -- unusable anyway; voiding it too keeps the unique index of 0166 simple).
  UPDATE public.magic_link_tokens m SET code_hmac = NULL
    WHERE m.email = p_email AND m.code_hmac IS NOT NULL;
  INSERT INTO public.magic_link_tokens (id, email, token_hash, ip_hmac, created_at, expires_at, code_hmac)
    VALUES (gen_random_uuid(), p_email, p_token_hash, p_ip_hmac, t, t + p_ttl, p_code_hmac);
  RETURN true;
END
$$;
