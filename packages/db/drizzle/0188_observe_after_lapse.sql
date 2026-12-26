-- Hand-written. F12-2: ADR-006 §7.2 item 3 (amendment A1), which amends ADR-007 §2.4 item 1 for
-- `http.request` only. Such a delegated execution leaves UNKNOWN by observation only when a result
-- report with outcome `unknown` was accepted while its token was live (`late = false`). After a
-- token that expired with no report, a late report or a revoked token (the kill switch revokes
-- it), a `present` read is stored and changes nothing: a person decides (ADR-007 §2.4 item 2).
-- The report row is matched, not an event's reason, which the erasure guard may rewrite. Other
-- types (the connector adapters) are unchanged. The guard of 0080 still decides every other
-- transition.
CREATE FUNCTION refuse_observed_after_lapse() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.axis = 'execution' AND NEW.to_status = 'SUCCEEDED' AND NEW.source = 'reconcile'
     AND EXISTS (SELECT 1 FROM public.actions a
                   WHERE a.id = NEW.action_id AND a.org_id = NEW.org_id
                     AND a.execution_mode = 'delegated' AND a.type = 'http.request')
     AND NOT EXISTS (SELECT 1 FROM public.execution_reports r
                       WHERE r.org_id = NEW.org_id AND r.action_id = NEW.action_id
                         AND r.late IS FALSE AND r.outcome = 'unknown') THEN
    RAISE EXCEPTION 'observation_without_live_report: no live unknown report for this execution'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION refuse_observed_after_lapse() FROM PUBLIC;
--> statement-breakpoint
-- BEFORE triggers fire in name order: `action_events_apply` (0013) runs first and locks the action
-- FOR UPDATE, which serialises this check against `report_execution_result`.
CREATE TRIGGER action_events_observed_after_lapse BEFORE INSERT ON "action_events"
  FOR EACH ROW EXECUTE FUNCTION refuse_observed_after_lapse();
