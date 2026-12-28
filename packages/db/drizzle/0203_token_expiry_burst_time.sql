-- F16-39 (low). failure_burst counted a bad end by when it was recorded. A delegated token that
-- expires while the worker is suspended is ended (DISPATCHING -> UNKNOWN, source token_expiry) only
-- when the worker is back, so tokens of one key that expired far apart were all recorded in the
-- same minute and switched the key off. An end of the token_expiry job now counts at the earlier of
-- its token's expires_at and recorded_at, whatever its reason: token_expired, or token_revoked when
-- a switch turned on during the suspension revoked tokens that had already expired (0052). A token
-- revoked while live is ended before it expires and counts at recorded_at, as before. Every other
-- end counts at recorded_at. The windows still bound recorded_at too, so the scan reads the same
-- rows. execution_tokens.action_id is unique: the join adds no row. Known and accepted: ends whose
-- tokens all expired more than 15 minutes before the worker came back raise no alert.
-- scan_org_anomalies: the body of 0092 with the lines marked 0203.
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
                LEFT JOIN public.execution_tokens x ON x.action_id = e.action_id  -- 0203
              WHERE e.org_id = p_org AND e.axis = 'execution' AND e.to_status IN ('FAILED', 'UNKNOWN')
                AND e.recorded_at > t - interval '15 minutes' AND a.api_key_id IS NOT NULL
                AND (CASE WHEN e.source = 'token_expiry' AND x.expires_at < e.recorded_at
                     THEN x.expires_at ELSE e.recorded_at END) > t - interval '15 minutes'  -- 0203
                AND NOT a.sandbox  -- 0092
              ORDER BY 1 LOOP
      SELECT coalesce(max(s.occurred_at), '-infinity') INTO t_off FROM public.kill_switches s
        WHERE s.scope = 'api_key' AND s.org_id = p_org AND s.api_key_id = k AND s.state = 'off';
      w0 := greatest(t - interval '15 minutes', t_off);
      SELECT count(DISTINCT a.id) INTO cnt
        FROM public.action_events e JOIN public.actions a ON a.id = e.action_id
                LEFT JOIN public.execution_tokens x ON x.action_id = e.action_id  -- 0203
       WHERE e.org_id = p_org AND e.axis = 'execution' AND e.to_status IN ('FAILED', 'UNKNOWN')
         AND e.recorded_at > w0 AND e.recorded_at <= t
         AND (CASE WHEN e.source = 'token_expiry' AND x.expires_at < e.recorded_at
                     THEN x.expires_at ELSE e.recorded_at END) > w0  -- 0203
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
