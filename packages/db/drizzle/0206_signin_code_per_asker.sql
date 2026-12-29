DROP INDEX "magic_link_tokens_one_code";--> statement-breakpoint
CREATE UNIQUE INDEX "magic_link_tokens_one_code_per_asker" ON "magic_link_tokens" USING btree ("email","ip_hmac") WHERE "magic_link_tokens"."code_hmac" IS NOT NULL;
--> statement-breakpoint
-- Coordinator 29/12 item 7 (ADR-005b §2.1, line by C2 pending; needs maintainer approval): a
-- sign-in code is voided only by a new request of the same asker (the same ip_hmac, as the
-- per-asker caps of 0193). Above: the index, from schema.ts. Below: create_magic_link voids only
-- the asker's earlier code; verify_sign_in_code compares the typed code with every live code of
-- the address (up to 3 x maxLive), takes a right one, and counts a wrong try against each, under
-- the same per-address lock and daily cap of ten. Signatures and grants are unchanged.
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
  -- ADR-005b §2.1 (coordinator 29/12 item 7): one code per address and asker. Live or not, the
  -- same asker's earlier code goes; another asker's code is left alone, so a stranger's request
  -- cannot void the code the owner is about to type.
  UPDATE public.magic_link_tokens m SET code_hmac = NULL
    WHERE m.email = p_email AND m.ip_hmac = p_ip_hmac AND m.code_hmac IS NOT NULL;
  INSERT INTO public.magic_link_tokens (id, email, token_hash, ip_hmac, created_at, expires_at, code_hmac)
    VALUES (gen_random_uuid(), p_email, p_token_hash, p_ip_hmac, t, t + p_ttl, p_code_hmac);
  RETURN true;
END
$$;
--> statement-breakpoint
-- Item 7 and ADR-041 (C15, 8179748982): the comparison and counting of a typed sign-in code in one
-- internal body, so verify_sign_in_code and the two-step first step share it and no body is copied.
-- Returns the token hash of the link whose code was right (its code is taken), else null: a wrong
-- code is counted; a locked-out address, no live code or a lock wait over 2 s count nothing.
-- No grant: only the definer functions call it, in their own READ COMMITTED transaction.
CREATE FUNCTION take_sign_in_code(p_email text, p_code_hmac bytea, p_address_hmac text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  t timestamptz;
  d date;
  v_wrong integer;
  v_token text;
  v_same boolean;
  v_tries_lock integer := 0;
  -- §2.2: compared when there is nothing to compare with, so that no row costs one compare too.
  -- Kept on purpose: PL/pgSQL evaluates every assignment (p_code_hmac is a parameter, so the
  -- comparison cannot be folded away), 32 bytes against 32 bytes, as the UPDATE's own compare.
  -- The result is never read and changes nothing.
  c_dummy CONSTANT bytea := '\x0000000000000000000000000000000000000000000000000000000000000000';
  c_wrong_per_day CONSTANT integer := 10;
BEGIN
  IF (p_email IS NOT NULL AND octet_length(p_code_hmac) = 32
      AND p_address_hmac ~ '^[0-9a-f]{64}$') IS NOT TRUE THEN
    RAISE EXCEPTION 'take_sign_in_code: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'take_sign_in_code: run it in READ COMMITTED'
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
      RETURN NULL;
    END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  t := clock_timestamp();
  d := (timezone('UTC', t))::date;
  SELECT w.wrong INTO v_wrong FROM public.sign_in_code_wrong w
    WHERE w.address_hmac = p_address_hmac AND w.day = d;
  IF coalesce(v_wrong, 0) >= c_wrong_per_day THEN
    v_same := p_code_hmac = c_dummy;
    RETURN NULL;
  END IF;

  -- §2.2 with several askers (coordinator 29/12 item 7): every live code of the address is locked,
  -- since the database cannot tell which asker is typing. A right code is taken; otherwise the
  -- wrong try counts against every live code of the address, and a fifth wrong try voids it.
  PERFORM 1 FROM public.magic_link_tokens m
    WHERE m.email = p_email AND m.consumed_at IS NULL AND m.expires_at > t
      AND m.code_hmac IS NOT NULL AND m.code_attempts < 5 AND m.identity_provider IS NULL
    ORDER BY m.id
    FOR UPDATE;
  IF NOT FOUND THEN
    v_same := p_code_hmac = c_dummy;
    RETURN NULL;
  END IF;
  UPDATE public.magic_link_tokens m SET code_hmac = NULL
    WHERE m.id = (SELECT x.id FROM public.magic_link_tokens x
                   WHERE x.email = p_email AND x.consumed_at IS NULL AND x.expires_at > t
                     AND x.code_hmac = p_code_hmac AND x.code_attempts < 5
                     AND x.identity_provider IS NULL
                   ORDER BY x.created_at DESC, x.id LIMIT 1)
    RETURNING m.token_hash INTO v_token;
  IF v_token IS NULL THEN
    UPDATE public.magic_link_tokens m
      SET code_attempts = m.code_attempts + 1,
          code_hmac = CASE WHEN m.code_attempts + 1 >= 5 THEN NULL ELSE m.code_hmac END
      WHERE m.email = p_email AND m.consumed_at IS NULL AND m.expires_at > t
        AND m.code_hmac IS NOT NULL AND m.code_attempts < 5 AND m.identity_provider IS NULL;
    INSERT INTO public.sign_in_code_wrong AS w (address_hmac, day, wrong)
      VALUES (p_address_hmac, d, 1)
      ON CONFLICT (address_hmac, day) DO UPDATE SET wrong = least(w.wrong + 1, c_wrong_per_day);
    RETURN NULL;
  END IF;
  RETURN v_token;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION take_sign_in_code(text, bytea, text) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION verify_sign_in_code(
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
  v_token text;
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

  v_token := public.take_sign_in_code(p_email, p_code_hmac, p_address_hmac);
  IF v_token IS NULL THEN
    RETURN;
  END IF;
  -- The link's own sign-in, in this transaction, on the row this statement holds locked.
  RETURN QUERY SELECT s.session_id, s.org_id, s.user_id, s.person_id, s.created, s.expires_at
    FROM public.sign_in_with_magic_link(v_token, p_session_secret_hash, p_ip_hmac, p_session_ttl,
           p_signups_per_ip_day, p_budget_limit_micros, p_budget_currency, NULL) s;
END
$$;
