\set ON_ERROR_STOP on
BEGIN READ ONLY;
WITH members AS (
  SELECT :'org_a'::uuid AS id UNION SELECT :'org_b'::uuid
), target AS (
  SELECT a.* FROM actions a JOIN members m ON m.id = a.org_id
  WHERE a.idempotency_key LIKE 'load:' || :'run_id' || ':%'
    AND a.idempotency_key NOT LIKE 'load:' || :'run_id' || ':seed:%'
), approved AS (
  SELECT a.id FROM target a JOIN approvals p ON p.action_id = a.id AND p.org_id = a.org_id
   WHERE p.decision = 'approve' AND p.snapshot_hash = a.snapshot_hash
), budget_state AS (
  SELECT b.id, b.limit_micros,
    (SELECT coalesce(sum(r.amount_micros), 0) FROM cost_reservations r
      WHERE r.budget_id = b.id AND (r.status = 'PENDING' OR
              (r.status = 'RESERVED' AND r.expires_at > transaction_timestamp()))) AS held,
    -- This fixture posts whole-unit metered amounts only. Every other entry kind is a violation.
    (SELECT coalesce(sum(c.amount_num), 0) FROM cost_entries c JOIN cost_reservations r USING (operation_id)
      WHERE r.budget_id = b.id AND c.kind = 'metered' AND c.amount_den = 1
        AND date_trunc('month', c.occurred_at AT TIME ZONE 'UTC') =
            date_trunc('month', transaction_timestamp() AT TIME ZONE 'UTC')) AS spent
  FROM budgets b JOIN members m ON m.id = b.org_id
), totals AS (
  SELECT
    (SELECT count(DISTINCT org_id) <> 2 FROM target) AS missing_org,
    (SELECT count(*) FROM (SELECT t.action_id FROM execution_tokens t JOIN target a ON t.action_id = a.id GROUP BY t.action_id HAVING count(*) > 1) x) AS duplicate_tokens,
    (SELECT count(*) FROM (SELECT e.action_id FROM action_events e JOIN target a ON e.action_id = a.id WHERE e.axis = 'execution' AND e.to_status IN ('SUCCEEDED', 'FAILED', 'UNKNOWN') GROUP BY e.action_id HAVING count(*) > 1) x) AS duplicate_outcomes,
    (SELECT count(*) FROM (SELECT r.action_id FROM execution_reports r JOIN target a ON r.action_id = a.id WHERE NOT r.late GROUP BY r.action_id HAVING count(*) > 1) x) AS duplicate_reports,
    (SELECT count(*) FROM (SELECT u.org_id, u.provider_request_id FROM usage_records u JOIN members m ON m.id = u.org_id WHERE u.provider = 'load-fixture' AND u.provider_request_id LIKE 'load:' || :'run_id' || ':%' GROUP BY u.org_id, u.provider_request_id HAVING count(*) > 1) x) AS duplicate_cost,
    (SELECT count(*) FROM target a JOIN execution_tokens t ON t.action_id = a.id LEFT JOIN approved p ON p.id = a.id WHERE a.policy_decision <> 'ALLOW' AND p.id IS NULL) AS approval_bypass,
    (SELECT count(*) FROM target a JOIN model_operations o ON o.action_id = a.id JOIN cost_reservations r ON r.operation_id = o.id WHERE a.execution_status IN ('SUCCEEDED', 'FAILED') AND r.status = 'RESERVED') AS stale_holds,
    (SELECT count(*) FROM budget_state WHERE spent + held > limit_micros) AS exceeded_budgets,
    (SELECT count(*) FROM cost_entries c JOIN members m ON m.id = c.org_id WHERE c.kind <> 'metered' OR c.amount_den <> 1) AS unsupported_entries,
    (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction') AS idle_transactions
)
SELECT *, NOT (missing_org OR duplicate_tokens + duplicate_outcomes + duplicate_reports + duplicate_cost +
  approval_bypass + stale_holds + exceeded_budgets + unsupported_entries + idle_transactions > 0) AS audit_ok
FROM totals \gset
\echo org_missing=:missing_org tokens=:duplicate_tokens outcomes=:duplicate_outcomes reports=:duplicate_reports cost=:duplicate_cost approvals=:approval_bypass holds=:stale_holds budgets=:exceeded_budgets unsupported_entries=:unsupported_entries idle_transactions=:idle_transactions
ROLLBACK;
\if :audit_ok
  \echo Receipt and ledger checks passed.
\else
  DO $$ BEGIN RAISE EXCEPTION 'fixture ledger audit failed'; END $$;
\endif
