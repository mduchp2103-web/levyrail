-- ADR-032 §3.8 (#1917): the daily verification quota. A verification counts when it is created
-- (201 or 202); a replay neither counts nor is refused. The count is a new column of org_daily_usage,
-- on the UTC day of the database clock, as take_action_quota (0029) takes it.
-- * New column: org_daily_usage.verifications integer not null default 0, CHECK >= 0.
-- * New SQLSTATE: LRV05 quota_exceeded (beside 0153's LRV01–LRV04), raised by the 18-argument
--   create_verification below when the org's day is at p_max_per_day; nothing is stored.
ALTER TABLE "org_daily_usage" ADD COLUMN "verifications" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "org_daily_usage" ADD CONSTRAINT "org_daily_usage_verifications_nonnegative" CHECK ("org_daily_usage"."verifications" >= 0);--> statement-breakpoint
-- Hand-written from here.
-- create_verification with the day's limit, p_max_per_day (0 to 1 000 000; the route's config,
-- LEVYRAIL_FREE_VERIFICATIONS_PER_DAY). It runs the create of 0153 unchanged, then, for a new row
-- only, takes one unit of the verification's org's row for today; over the limit it raises LRV05
-- quota_exceeded, which aborts the statement: the verification, its event and its job are not
-- stored. A replay (either path of 0153) returns before the count. The org is p_org as 0153 has
-- checked it against the session (app_org_visible): the org the row is stored in, so a child org
-- counts in its own row, never its agency's. One INSERT … ON CONFLICT DO UPDATE takes the row lock:
-- N concurrent creates at the limit store exactly the units left. The 17-argument signature of 0153
-- is kept for its callers until they pass a limit; it counts nothing.
CREATE FUNCTION create_verification(
  p_id uuid, p_org uuid, p_agent uuid, p_key uuid, p_user uuid,
  p_type text, p_provider text, p_account uuid, p_object_id text, p_since timestamptz,
  p_tier text, p_wait text, p_external jsonb, p_idempotency_key text, p_request_sha256 text,
  p_expected_sha256 text, p_payload jsonb, p_max_per_day integer)
RETURNS TABLE (verification_id uuid, replay boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  d date := (pg_catalog.clock_timestamp() AT TIME ZONE 'UTC')::date;
  got uuid;
  rep boolean;
  n integer;
BEGIN
  IF p_max_per_day IS NULL OR p_max_per_day < 0 OR p_max_per_day > 1000000 THEN
    RAISE EXCEPTION 'create_verification: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT c.verification_id, c.replay INTO got, rep
    FROM public.create_verification(p_id, p_org, p_agent, p_key, p_user, p_type, p_provider, p_account,
      p_object_id, p_since, p_tier, p_wait, p_external, p_idempotency_key, p_request_sha256,
      p_expected_sha256, p_payload) c;
  IF rep IS NOT TRUE THEN
    INSERT INTO public.org_daily_usage AS u (org_id, day, verifications)
      SELECT p_org, d, 1 WHERE p_max_per_day >= 1
      ON CONFLICT (org_id, day) DO UPDATE SET verifications = u.verifications + 1
        WHERE u.verifications < p_max_per_day
      RETURNING u.verifications INTO n;
    IF n IS NULL THEN
      RAISE EXCEPTION 'quota_exceeded' USING ERRCODE = 'LRV05';
    END IF;
  END IF;
  verification_id := got; replay := rep;
  RETURN NEXT;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION create_verification(uuid, uuid, uuid, uuid, uuid, text, text, uuid, text, timestamptz,
  text, text, jsonb, text, text, text, jsonb, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION create_verification(uuid, uuid, uuid, uuid, uuid, text, text, uuid, text, timestamptz,
  text, text, jsonb, text, text, text, jsonb, integer) TO levyrail_app;
