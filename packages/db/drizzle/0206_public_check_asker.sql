ALTER TABLE "verifications" ADD COLUMN "public_check_asker_sha256" "bytea";--> statement-breakpoint
-- ADR-038 section 8 item 4: a keyed hash of the account that asked for a check with an agent key.
-- It is written once by create_public_check, read only by public_check_result_for_asker, and
-- cleared whenever the address is cleared (end of retention, withdrawal, refused host).
CREATE OR REPLACE FUNCTION verifications_public_check_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.type = 'web.page_contains'
       AND (NEW.public_check_url IS NULL OR NEW.rechecks_of IS NOT NULL OR NEW.tier <> 'lite' OR NEW.provider <> 'web'
            OR num_nonnulls(NEW.object_id, NEW.account_id, NEW.external, NEW.api_key_id) > 0) THEN
      RAISE EXCEPTION 'verifications: a check of a public page has an address, and no object, account, key or external id'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.public_check_asker_sha256 IS NOT NULL
       AND (NEW.type <> 'web.page_contains' OR pg_catalog.octet_length(NEW.public_check_asker_sha256) <> 32) THEN
      RAISE EXCEPTION 'verifications: the asker hash is 32 bytes, on a check of a public page only'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  -- The asker hash is written once, at the insert, and goes with the address.
  IF NEW.public_check_url IS NULL THEN
    NEW.public_check_asker_sha256 := NULL;
  ELSIF NEW.public_check_asker_sha256 IS DISTINCT FROM OLD.public_check_asker_sha256 THEN
    RAISE EXCEPTION 'verifications: a check keeps its asker hash until its address goes'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF (NEW.public_check_id, NEW.check_secret_sha256) IS DISTINCT FROM (OLD.public_check_id, OLD.check_secret_sha256)
     OR (NEW.public_check_url IS DISTINCT FROM OLD.public_check_url
         AND (NEW.public_check_url IS NOT NULL
              OR (OLD.created_at > pg_catalog.clock_timestamp() - interval '90 days'
                  AND public.public_check_withdrawn(OLD.id) IS NOT TRUE
                  AND NOT public.public_check_host_refused(public.public_check_host(OLD.public_check_url))))) THEN
    RAISE EXCEPTION 'verifications: a check keeps its id and secret, and its address for 90 days, until withdrawn or its host refused'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- create_public_check with the asker hash (NULL for a check made without an account). The
-- seven-argument function of 0198 stays for the release deployed before this one.
CREATE FUNCTION create_public_check(p_id uuid, p_public_id text, p_url text, p_site text, p_contains text,
                                    p_expected_sha256 text, p_secret_sha256 text,
                                    p_asker_sha256 bytea)
RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org constant uuid := '00000000-0000-4000-8000-000000000038';
  actor constant uuid := '00000000-0000-4000-8000-000000000138';
  host constant text := public.public_check_host(p_url);
  now_ constant timestamptz := pg_catalog.clock_timestamp();
  counter record;
  n integer;
BEGIN
  IF p_asker_sha256 IS NOT NULL AND pg_catalog.octet_length(p_asker_sha256) <> 32 THEN
    RAISE EXCEPTION 'create_public_check: the asker hash is 32 bytes' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF (pg_catalog.char_length(p_contains) BETWEEN 20 AND 500 AND pg_catalog.octet_length(p_url) <= 2048
      AND p_url ~ '^https://([a-z0-9]([a-z0-9-]*[a-z0-9])?[.])+[a-z]([a-z0-9-]*[a-z0-9])?(/[!-~]*)?$'
      AND p_site ~ '^[^.].*[.]' AND (host = p_site OR pg_catalog.right(host, pg_catalog.length(p_site) + 1) = '.' || p_site)) IS NOT TRUE THEN
    RAISE EXCEPTION 'create_public_check: an address of a public name, its domain, and a text of 20 to 500 characters'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF public.public_check_host_refused(host) THEN
    RAISE EXCEPTION 'host_refused' USING ERRCODE = 'LRC01';
  END IF;
  FOR counter IN SELECT * FROM (VALUES
      (1, 'public_check_all:', '', 1000),
      (2, 'public_check_site:', p_site, 200),
      (3, 'public_check_host:', pg_catalog.regexp_replace(host, '^www[.]', ''), 50)) c (place, kind, of, most) ORDER BY place
  LOOP
    INSERT INTO public.rate_limit_buckets AS b (bucket, window_seconds, window_start, count)
      VALUES (counter.kind || pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(counter.of, 'UTF8')), 'hex'), 86400,
              pg_catalog.to_timestamp(pg_catalog.floor(extract(epoch FROM now_) / 86400) * 86400), 1)
      ON CONFLICT (bucket, window_seconds, window_start) DO UPDATE SET count = b.count + 1
      RETURNING b.count INTO n;
    IF n > counter.most THEN
      RAISE EXCEPTION 'public_check_ceiling' USING ERRCODE = 'LRC02';
    END IF;
  END LOOP;
  -- The first check of all makes the organization and its actor, once.
  IF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = actor) THEN
    INSERT INTO public.organizations (id, kind, name, internal) VALUES (org, 'platform', 'Levyrail public checks', true)
      ON CONFLICT DO NOTHING;
    INSERT INTO public.users (id, org_id, display_name, role) VALUES (actor, org, 'Levyrail', 'viewer') ON CONFLICT DO NOTHING;
  END IF;
  INSERT INTO public.verifications (id, org_id, created_by_user_id, type, provider, since, tier, wait,
      idempotency_key, request_sha256, expected_sha256, payload, state, created_at, public_check_id,
      public_check_url, check_secret_sha256, public_check_asker_sha256)
    VALUES (p_id, org, actor, 'web.page_contains', 'web', now_, 'lite', 'sync',
      'user:' || actor::text || ':' || p_id::text,
      pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to('web:' || p_url || ' ' || p_expected_sha256, 'UTF8')), 'hex'),
      p_expected_sha256, pg_catalog.jsonb_build_object('contains', p_contains), 'reading', now_, p_public_id,
      p_url, p_secret_sha256, p_asker_sha256);
  INSERT INTO public.verification_events (id, org_id, verification_id, type, data, occurred_at)
    VALUES (pg_catalog.gen_random_uuid(), org, p_id, 'verify_only.created', '{"tier":"lite","wait":"sync"}'::jsonb, now_);
  INSERT INTO public.verification_jobs (id, org_id, verification_id, run_after, created_at)
    VALUES (pg_catalog.gen_random_uuid(), org, p_id, now_, now_);
  RETURN (SELECT v.created_at FROM public.verifications v WHERE v.id = p_id);
END
$$;
--> statement-breakpoint
-- public_check_result_for_asker (the app): the result for the account whose keyed hash is on the
-- check. Another account, a check made without an account, a withdrawn, expired or unknown check: no row.
CREATE FUNCTION public_check_result_for_asker(p_public_id text, p_asker_sha256 bytea)
RETURNS TABLE (verification_id uuid, state text, verdict text, code text, retention_until timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT v.id, v.state, v.verdict, v.code, v.created_at + interval '90 days'
    FROM public.verifications v
   WHERE v.public_check_id = p_public_id AND p_asker_sha256 IS NOT NULL
     AND pg_catalog.octet_length(p_asker_sha256) = 32
     AND v.public_check_asker_sha256 = p_asker_sha256
     AND v.created_at > pg_catalog.statement_timestamp() - interval '90 days'
     AND public.public_check_withdrawn(v.id) IS NOT TRUE;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION create_public_check(uuid, text, text, text, text, text, text, bytea),
  public_check_result_for_asker(text, bytea) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION create_public_check(uuid, text, text, text, text, text, text, bytea),
  public_check_result_for_asker(text, bytea) TO levyrail_app;
