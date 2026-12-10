-- Issue #745 item 3: ops_snapshot().budgets_over_80pct counted every METERED and RECONCILED hold
-- at its cap, of every month, so a budget in real use read "over 80 %" for good. It now counts a
-- real budget when spent + held >= 80 % of its limit, with spent the exact spent of the current
-- UTC month by the rule of the reserve step (check_reservation_start, 0055) and of the budget
-- read (GET /v1/budget): per operation the reconciled entries replace the metered ones,
-- adjustments are added, overage notes are not, and a net credit counts as 0.
-- No table, no index, no lock beyond the two function definitions; reads only.

-- budget_month_spent: the spent of one budget in the UTC month of p_at, as one exact fraction
-- (den > 0, num >= 0). For ops_snapshot only: it runs as its caller, and the roles of the
-- application may not call it.
CREATE FUNCTION budget_month_spent(p_budget uuid, p_at timestamptz, OUT num numeric, OUT den numeric)
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  e record;
  g numeric;
  -- The UTC month of p_at, as timestamp arithmetic (0050: timestamptz + interval '1 month' would
  -- add the month in the session's time zone).
  m0 timestamptz := date_trunc('month', p_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  m1 timestamptz := (date_trunc('month', p_at AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC';
BEGIN
  num := 0;
  den := 1;
  FOR e IN
    WITH month_entries AS (
      SELECT ce.operation_id, ce.kind, ce.amount_num, ce.amount_den
        FROM public.cost_entries ce
        JOIN public.cost_reservations cr ON cr.operation_id = ce.operation_id
        WHERE cr.budget_id = p_budget AND ce.kind <> 'overage'
          AND ce.occurred_at >= m0 AND ce.occurred_at < m1
    ), per_operation AS (
      SELECT operation_id, bool_or(kind = 'reconciled') AS has_reconciled
        FROM month_entries GROUP BY operation_id
    )
    SELECT me.amount_num, me.amount_den
      FROM month_entries me JOIN per_operation po USING (operation_id)
      WHERE me.kind = 'adjustment'
         OR me.kind = CASE WHEN po.has_reconciled THEN 'reconciled' ELSE 'metered' END
  LOOP
    num := num * e.amount_den + e.amount_num * den;
    den := den * e.amount_den;
    g := gcd(num, den);
    IF g > 1 THEN
      num := num / g;
      den := den / g;
    END IF;
  END LOOP;
  -- A credit never buys room above the limit (issue #745 item 2): spent is at least 0.
  IF num < 0 THEN
    num := 0;
    den := 1;
  END IF;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION budget_month_spent(uuid, timestamptz) FROM PUBLIC;
--> statement-breakpoint
-- ops_snapshot: the body of 0092 with the budget count above. Columns, types, order, owner and
-- grants are unchanged (CREATE OR REPLACE keeps them).
CREATE OR REPLACE FUNCTION ops_snapshot() RETURNS TABLE (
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
  -- A real budget that has ever held something, with what stands against its limit now: the exact
  -- spent of the current UTC month (budget_month_spent, the reserve step's rule) as a fraction,
  -- and what is held (RESERVED before its expiry, every PENDING). No float anywhere.
  used AS (
    SELECT b.limit_micros, s.num, s.den,
           (SELECT coalesce(sum(r.amount_micros) FILTER (
                     WHERE r.status = 'PENDING'
                        OR (r.status = 'RESERVED' AND r.expires_at > t.now)), 0)
              FROM public.cost_reservations r WHERE r.budget_id = b.id) AS held
      FROM public.budgets b CROSS JOIN t
     CROSS JOIN LATERAL public.budget_month_spent(b.id, t.now) s
     WHERE NOT b.sandbox
       AND EXISTS (SELECT 1 FROM public.cost_reservations r WHERE r.budget_id = b.id)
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
    (SELECT count(*) FROM used u
      WHERE (u.num + u.held * u.den) * 10 >= u.limit_micros * u.den * 8)::integer,
    (SELECT count(*) FROM public.budgets b
      WHERE b.blocked_at IS NOT NULL AND NOT b.sandbox)::integer,
    (SELECT count(*) FROM public.cost_reservations r
      WHERE r.status = 'RESERVED' AND r.expires_at <= t.now)::integer,
    (SELECT floor(extract(epoch FROM t.now - max(h.seen_at)))::integer
       FROM public.worker_heartbeats h),
    t.now
  FROM t;
$$;
