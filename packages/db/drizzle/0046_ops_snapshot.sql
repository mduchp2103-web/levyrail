-- LEV-009 (#274, docs/lev-005/deploy-spec.md §6): counts for the alert probe, and the group role
-- that may read them. Pattern of ADR-005a: a NOLOGIN group with no table privilege and exactly one
-- function; the login that is its member is created by the migration job (C7).
--
-- ops_snapshot() returns ONE row of aggregates over every tenant: no org id, no action id, no text
-- a tenant wrote. It only counts; thresholds live with the probe. It runs as its owner (the tables'
-- owner, whom no tenant policy binds) and writes nothing.
DO $$ BEGIN
  CREATE ROLE levyrail_ops NOLOGIN NOSUPERUSER NOBYPASSRLS;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END $$;
--> statement-breakpoint
-- A role of that name that was already there is kept only if it is the plain group above: the
-- grants below must not land on a role that can log in, bypass RLS or reach another role's rights.
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles r
    WHERE r.rolname = 'levyrail_ops'
      AND (r.rolcanlogin OR r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication)
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles r ON r.oid = m.member
    WHERE r.rolname = 'levyrail_ops'
  ) THEN
    RAISE EXCEPTION 'levyrail_ops exists with an attribute or a membership a group role must not have'
      USING ERRCODE = 'invalid_role_specification';
  END IF;
END $$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO levyrail_ops;
--> statement-breakpoint
CREATE FUNCTION ops_snapshot() RETURNS TABLE (
  jobs_overdue_dispatch integer,
  jobs_overdue_reconcile integer,
  jobs_overdue_verify integer,
  jobs_oldest_overdue_s integer,
  jobs_lease_expired integer,
  executions_unknown_1h integer,
  verifications_unknown_1h integer,
  budgets_over_80pct integer,
  budgets_blocked integer,
  reservations_expired_unreleased integer,
  worker_heartbeat_age_s integer,
  snapshot_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH t AS (SELECT now() AS now),
  -- A queued job is overdue two minutes after it could first run.
  overdue AS (
    SELECT j.kind, j.run_after FROM public.jobs j, t
     WHERE j.status = 'queued' AND j.run_after < t.now - interval '2 minutes'
  ),
  -- The time an action entered its current UNKNOWN is its latest event to UNKNOWN on that axis, by
  -- the database's own clock (recorded_at), never a time a caller supplied.
  unknown_since AS (
    SELECT e.action_id, e.axis, max(e.recorded_at) AS since
      FROM public.action_events e
     WHERE e.to_status = 'UNKNOWN' AND e.from_status <> 'UNKNOWN'
       AND e.axis IN ('execution', 'verification')
     GROUP BY e.action_id, e.axis
  ),
  -- Spent and held as check_reservation_start (0019) counts them: METERED and RECONCILED in full,
  -- RESERVED before its expiry, every PENDING. Compared as numeric; no float anywhere.
  used AS (
    SELECT r.budget_id,
           coalesce(sum(r.amount_micros) FILTER (
             WHERE r.status IN ('METERED', 'RECONCILED', 'PENDING')
                OR (r.status = 'RESERVED' AND r.expires_at > t.now)), 0) AS micros
      FROM public.cost_reservations r, t
     GROUP BY r.budget_id
  )
  SELECT
    (SELECT count(*) FROM overdue WHERE kind = 'dispatch')::integer,
    (SELECT count(*) FROM overdue WHERE kind = 'reconcile')::integer,
    (SELECT count(*) FROM overdue WHERE kind = 'verify')::integer,
    (SELECT floor(extract(epoch FROM t.now - min(run_after)))::integer FROM overdue),
    (SELECT count(*) FROM public.jobs j
      WHERE j.status = 'claimed' AND j.lease_until <= t.now)::integer,
    (SELECT count(*) FROM public.actions a
       JOIN unknown_since u ON u.action_id = a.id AND u.axis = 'execution'
      WHERE a.execution_status = 'UNKNOWN' AND u.since < t.now - interval '1 hour')::integer,
    (SELECT count(*) FROM public.actions a
       JOIN unknown_since u ON u.action_id = a.id AND u.axis = 'verification'
      WHERE a.verification_status = 'UNKNOWN' AND u.since < t.now - interval '1 hour')::integer,
    (SELECT count(*) FROM public.budgets b JOIN used u ON u.budget_id = b.id
      WHERE u.micros * 10 >= b.limit_micros * 8)::integer,
    (SELECT count(*) FROM public.budgets b WHERE b.blocked_at IS NOT NULL)::integer,
    (SELECT count(*) FROM public.cost_reservations r
      WHERE r.status = 'RESERVED' AND r.expires_at <= t.now)::integer,
    (SELECT floor(extract(epoch FROM t.now - max(h.seen_at)))::integer
       FROM public.worker_heartbeats h),
    t.now
  FROM t;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION ops_snapshot() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION ops_snapshot() TO levyrail_ops;
