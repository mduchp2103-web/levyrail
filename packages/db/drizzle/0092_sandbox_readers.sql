-- ADR-014 §2.2 (sandbox 2/3, first half): every reader of an org's budgets and actions that
-- speaks about real money or raises an alert skips the sandbox rows of 0090. This
-- lands before anything calls ensure_sandbox_budget (review of #1126). Hand-written; no table
-- changes.
-- scan_org_anomalies: the body of 0058 with two added conditions (marked "0092"). A sandbox key
-- is not among the keys whose failures are counted (every action of a key carries the key's
-- flag, 0090), so it gets no alert and no automatic kill switch; and the sandbox budget has no
-- overage and no spend rate.
CREATE OR REPLACE FUNCTION scan_org_anomalies(p_org uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  st public.anomaly_settings%ROWTYPE;
  t timestamptz := clock_timestamp();
  n integer := 0;
  k uuid;
  b public.budgets%ROWTYPE;
  t_off timestamptz;
  w0 timestamptz;
  cnt integer;
  held numeric;
  l numeric;
  d numeric;
  scaled numeric;
  total numeric;
BEGIN
  SELECT s.* INTO st FROM public.anomaly_settings s WHERE s.org_id = p_org;
  IF NOT FOUND THEN
    st.spend_rate_enabled := true; st.spend_rate_threshold := 50; st.spend_rate_auto_switch := false;
    st.failure_burst_enabled := true; st.failure_burst_threshold := 5;
    st.failure_burst_auto_switch := true; st.overage_enabled := true;
  END IF;

  IF st.failure_burst_enabled THEN
    FOR k IN SELECT DISTINCT a.api_key_id
               FROM public.action_events e JOIN public.actions a ON a.id = e.action_id
              WHERE e.org_id = p_org AND e.axis = 'execution' AND e.to_status IN ('FAILED', 'UNKNOWN')
                AND e.recorded_at > t - interval '15 minutes' AND a.api_key_id IS NOT NULL
                AND NOT a.sandbox  -- 0092
              ORDER BY 1 LOOP
      SELECT coalesce(max(s.occurred_at), '-infinity') INTO t_off FROM public.kill_switches s
        WHERE s.scope = 'api_key' AND s.org_id = p_org AND s.api_key_id = k AND s.state = 'off';
      w0 := greatest(t - interval '15 minutes', t_off);
      SELECT count(DISTINCT a.id) INTO cnt
        FROM public.action_events e JOIN public.actions a ON a.id = e.action_id
       WHERE e.org_id = p_org AND e.axis = 'execution' AND e.to_status IN ('FAILED', 'UNKNOWN')
         AND e.recorded_at > w0 AND e.recorded_at <= t
         AND a.api_key_id = k AND a.execution_status IN ('FAILED', 'UNKNOWN');
      IF cnt >= st.failure_burst_threshold THEN
        n := n + public.record_anomaly(p_org, 'failure_burst', k, NULL, w0, t, interval '15 minutes',
                                       cnt, st.failure_burst_threshold, NULL, NULL,
                                       st.failure_burst_auto_switch);
      END IF;
    END LOOP;
  END IF;

  IF st.spend_rate_enabled OR st.overage_enabled THEN
    SELECT coalesce(max(s.occurred_at), '-infinity') INTO t_off FROM public.kill_switches s
      WHERE s.scope = 'org' AND s.org_id = p_org AND s.state = 'off';
    FOR b IN SELECT x.* FROM public.budgets x WHERE x.org_id = p_org AND x.period = 'month'
                AND NOT x.sandbox  -- 0092
              ORDER BY x.id LOOP
      IF st.overage_enabled THEN
        w0 := t - interval '60 minutes';
        SELECT count(DISTINCT ce.operation_id) INTO cnt
          FROM public.cost_entries ce JOIN public.cost_reservations cr ON cr.operation_id = ce.operation_id
         WHERE cr.budget_id = b.id AND ce.kind = 'overage' AND ce.recorded_at > w0 AND ce.recorded_at <= t;
        IF cnt >= 1 THEN
          n := n + public.record_anomaly(p_org, 'overage', NULL, b.id, w0, t, interval '60 minutes',
                                         cnt, 1, NULL, NULL, false);
        END IF;
      END IF;
      IF st.spend_rate_enabled AND b.limit_micros > 0 THEN
        w0 := greatest(t - interval '60 minutes', t_off);
        -- Held: what the reserve step counts as held now, of the holds made in the window.
        SELECT coalesce(sum(cr.amount_micros), 0) INTO held FROM public.cost_reservations cr
         WHERE cr.budget_id = b.id AND cr.created_at > w0 AND cr.created_at <= t
           AND ((cr.status = 'RESERVED' AND cr.expires_at > t) OR cr.status = 'PENDING');
        -- Spent: the entries recorded in the window, chosen as the reserve step chooses them
        -- (0050): adjustments, and reconciled where the operation has one, else metered. Exact:
        -- every fraction is brought to the least common denominator; nothing is divided.
        l := 1;
        FOR d IN SELECT DISTINCT ce.amount_den
                   FROM public.cost_entries ce JOIN public.cost_reservations cr ON cr.operation_id = ce.operation_id
                  WHERE cr.budget_id = b.id AND ce.recorded_at > w0 AND ce.recorded_at <= t LOOP
          l := lcm(l, d);
        END LOOP;
        SELECT coalesce(sum(ce.amount_num * div(l, ce.amount_den)), 0) INTO scaled
          FROM public.cost_entries ce JOIN public.cost_reservations cr ON cr.operation_id = ce.operation_id
         WHERE cr.budget_id = b.id AND ce.recorded_at > w0 AND ce.recorded_at <= t
           AND (ce.kind = 'adjustment'
                OR ce.kind = CASE WHEN EXISTS (SELECT 1 FROM public.cost_entries r
                                                WHERE r.operation_id = ce.operation_id AND r.kind = 'reconciled')
                                  THEN 'reconciled' ELSE 'metered' END);
        total := held * l + greatest(scaled, 0);  -- in units of 1/l micro
        IF total > 0 AND total * 100 >= st.spend_rate_threshold::numeric * b.limit_micros * l THEN
          n := n + public.record_anomaly(p_org, 'spend_rate', NULL, b.id, w0, t, interval '60 minutes',
                 least(div(total * 100, b.limit_micros * l), 2147483647)::integer,
                 st.spend_rate_threshold, div(total + l - 1, l), b.limit_micros,
                 st.spend_rate_auto_switch);
        END IF;
      END IF;
    END LOOP;
  END IF;
  RETURN n;
END
$$;
--> statement-breakpoint
-- ops_snapshot: the body of 0046; budgets_over_80pct and budgets_blocked count real budgets
-- only. The job, execution and reservation counts stay as they are: a stuck sandbox action or an
-- unreleased sandbox hold is as much the operator's business as a real one.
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
      WHERE u.micros * 10 >= b.limit_micros * 8 AND NOT b.sandbox)::integer,
    (SELECT count(*) FROM public.budgets b
      WHERE b.blocked_at IS NOT NULL AND NOT b.sandbox)::integer,
    (SELECT count(*) FROM public.cost_reservations r
      WHERE r.status = 'RESERVED' AND r.expires_at <= t.now)::integer,
    (SELECT floor(extract(epoch FROM t.now - max(h.seen_at)))::integer
       FROM public.worker_heartbeats h),
    t.now
  FROM t;
$$;
