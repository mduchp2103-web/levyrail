-- LEV-008, need-migration issue #191 slice B1 (ADR-005 §2.5, §2.10): database-backed rate limits
-- and the daily action quota. Both hold across restarts and replicas.
-- * rate_limit_buckets: no tenant data, no grant to any runtime role; written only by
--   rate_limit_hit(), executable by levyrail_app only. The auth role (ADR-005a) keeps exactly its
--   sign-in functions: the API counts every request, the auth routes included, on its main pool
--   before it routes (ADR-005 §2.5 "per-IP limit → authentication → …").
-- * org_daily_usage: a tenant reads its own rows (RLS); the count moves only through
--   take_action_quota(), which takes the org from app.org_id and the day from the database clock.
CREATE TABLE "org_daily_usage" (
	"org_id" uuid NOT NULL,
	"day" date NOT NULL,
	"actions" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "org_daily_usage_org_id_day_pk" PRIMARY KEY("org_id","day"),
	CONSTRAINT "org_daily_usage_actions_nonnegative" CHECK ("org_daily_usage"."actions" >= 0)
);
--> statement-breakpoint
CREATE TABLE "rate_limit_buckets" (
	"bucket" text NOT NULL,
	"window_seconds" integer NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"count" integer NOT NULL,
	CONSTRAINT "rate_limit_buckets_bucket_window_seconds_window_start_pk" PRIMARY KEY("bucket","window_seconds","window_start"),
	CONSTRAINT "rate_limit_buckets_bucket_format" CHECK ("rate_limit_buckets"."bucket" ~ '^[a-z][a-z_]{0,31}:([0-9a-f]{64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'),
	CONSTRAINT "rate_limit_buckets_window_seconds_range" CHECK ("rate_limit_buckets"."window_seconds" BETWEEN 1 AND 86400),
	CONSTRAINT "rate_limit_buckets_count_positive" CHECK ("rate_limit_buckets"."count" >= 1)
);
--> statement-breakpoint
ALTER TABLE "org_daily_usage" ADD CONSTRAINT "org_daily_usage_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "rate_limit_buckets_window_idx" ON "rate_limit_buckets" USING btree ("window_start");
--> statement-breakpoint
REVOKE ALL ON "rate_limit_buckets", "org_daily_usage" FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "rate_limit_buckets" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "org_daily_usage" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT ON "org_daily_usage" TO levyrail_app;
--> statement-breakpoint
CREATE POLICY org_daily_usage_tenant ON "org_daily_usage" FOR SELECT TO levyrail_app
  USING (app_org_visible(org_id));
--> statement-breakpoint
-- rate_limit_hit: one hit on a fixed window. The window is aligned on the epoch by its length,
-- on the database clock; the length is part of the key, so one bucket name with two limits (per
-- hour and per day) is two counters even when both windows start at the same instant.
-- One INSERT … ON CONFLICT DO UPDATE takes the row lock, so N concurrent hits at the limit allow
-- exactly `p_max`. The counter stops at the integer maximum instead of overflowing.
-- Callers run it as its own statement, on the pool: inside a transaction the row lock would be
-- held until the caller commits (every request of that IP or key would queue behind it) and a
-- rollback would uncount the hit. The database cannot tell an explicit transaction from a single
-- statement reliably (with the extended query protocol the statement and transaction timestamps
-- always differ), so this is the caller's duty, stated in packages/db/src/api/limits.ts.
CREATE FUNCTION rate_limit_hit(p_bucket text, p_window_seconds integer, p_max integer)
RETURNS TABLE(allowed boolean, max_hits integer, remaining integer, reset_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  t timestamptz := clock_timestamp();
  w timestamptz;
  n integer;
BEGIN
  IF p_bucket IS NULL OR p_window_seconds IS NULL OR p_max IS NULL
     OR p_window_seconds < 1 OR p_window_seconds > 86400 OR p_max < 1 THEN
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
--> statement-breakpoint
-- take_action_quota: one unit of today's quota for the session's org, or false when the day is
-- full. The org is app.org_id (never an argument), the day is the UTC date of the database clock.
-- The propose code calls it in the same nested transaction (savepoint) as the insert of the
-- action, immediately before it: a unit is then tied to one action row. A replay, which inserts
-- nothing, takes none; a raced replay or a refused proposal rolls the savepoint back and the unit
-- with it; and the org's usage row is not locked while the CMS is read. A unit taken BEFORE that
-- savepoint would survive its rollback. The row lock of the UPDATE makes concurrent proposals at
-- the limit take exactly the units that are left. READ COMMITTED callers only see no error; under
-- REPEATABLE READ or SERIALIZABLE a concurrent taker raises 40001 (fail closed), never a stale
-- success.
CREATE FUNCTION take_action_quota(p_max integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid := public.app_current_org_id();
  d date := (clock_timestamp() AT TIME ZONE 'UTC')::date;
  n integer;
BEGIN
  IF o IS NULL THEN
    RAISE EXCEPTION 'take_action_quota: no organization in this session' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_max IS NULL OR p_max < 0 THEN
    RAISE EXCEPTION 'take_action_quota: invalid argument' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO public.org_daily_usage (org_id, day, actions) VALUES (o, d, 0)
    ON CONFLICT (org_id, day) DO NOTHING;
  UPDATE public.org_daily_usage u SET actions = u.actions + 1
    WHERE u.org_id = o AND u.day = d AND u.actions < p_max
    RETURNING u.actions INTO n;
  RETURN n IS NOT NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION rate_limit_hit(text, integer, integer), take_action_quota(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION rate_limit_hit(text, integer, integer) TO levyrail_app;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION take_action_quota(integer) TO levyrail_app;
