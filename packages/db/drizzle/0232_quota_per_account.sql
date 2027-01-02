-- ADR-005 §2.10, §12 item 10: the free daily numbers are counted per account. Forward-only.
-- The account of an organization is its parent, or itself when it has none. Its row of the UTC day
-- in org_daily_usage now takes the units of every client of the account; the limits do not change.
-- * take_action_quota (0029) and create_verification with the limit (0158): the same text, except
--   for the row they count in. Signatures, grants and error codes are unchanged.
-- * account_usage_today: new, for GET /v1/usage. A client cannot read its account's row (row-level
--   security), so this function returns the two counts of today and nothing else.
-- No table or column changes. Rows counted before this migration stay where they are: on the day
-- it runs, units a client took earlier that day are not in the account's count.
CREATE OR REPLACE FUNCTION take_action_quota(p_max integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  d date := (clock_timestamp() AT TIME ZONE 'UTC')::date;
  acct uuid;
  n integer;
BEGIN
  IF o IS NULL THEN
    RAISE EXCEPTION 'take_action_quota: no organization in this session' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_max IS NULL OR p_max < 0 THEN
    RAISE EXCEPTION 'take_action_quota: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT coalesce(g.parent_org_id, g.id) INTO acct FROM public.organizations g WHERE g.id = o;
  IF acct IS NULL THEN
    RAISE EXCEPTION 'take_action_quota: no organization in this session' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO public.org_daily_usage (org_id, day, actions) VALUES (acct, d, 0)
    ON CONFLICT (org_id, day) DO NOTHING;
  UPDATE public.org_daily_usage u SET actions = u.actions + 1
    WHERE u.org_id = acct AND u.day = d AND u.actions < p_max
    RETURNING u.actions INTO n;
  RETURN n IS NOT NULL;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION create_verification(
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
      SELECT coalesce(g.parent_org_id, g.id), d, 1 FROM public.organizations g
        WHERE g.id = p_org AND p_max_per_day >= 1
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
-- The counts of today for the account of the session's organization. No argument: a caller cannot
-- ask about another account. No row without an organization in the session.
CREATE FUNCTION account_usage_today() RETURNS TABLE (day date, actions integer, verifications integer)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT t.d, coalesce(u.actions, 0), coalesce(u.verifications, 0)
    FROM (SELECT (pg_catalog.clock_timestamp() AT TIME ZONE 'UTC')::date AS d) t
    JOIN public.organizations g ON g.id = public.app_current_org_id()
    LEFT JOIN public.org_daily_usage u
      ON u.org_id = coalesce(g.parent_org_id, g.id) AND u.day = t.d
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION account_usage_today() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION account_usage_today() TO levyrail_app;
