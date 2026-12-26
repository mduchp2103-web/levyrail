-- Hand-written. F12-2: ADR-007 §2.4 item 1, as amended by ADR-006 A1. A delegated execution
-- whose token lapsed (the token_expiry job ended it UNKNOWN: expired, or revoked, which a kill
-- switch does) or whose only report came after the deadline (late) never leaves UNKNOWN by
-- observation; it stays for a person's decision. The source `token_expiry` and the report's `late`
-- flag are matched, not the event's reason, which the erasure guard may rewrite. The guard of
-- 0080 (apply_action_event) still decides every other transition.
CREATE FUNCTION refuse_observed_after_lapse() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.axis = 'execution' AND NEW.to_status = 'SUCCEEDED' AND NEW.source = 'reconcile'
     AND EXISTS (SELECT 1 FROM public.actions a
                   WHERE a.id = NEW.action_id AND a.org_id = NEW.org_id
                     AND a.execution_mode = 'delegated')
     AND (EXISTS (SELECT 1 FROM public.action_events e
                    WHERE e.org_id = NEW.org_id AND e.action_id = NEW.action_id
                      AND e.axis = 'execution' AND e.to_status = 'UNKNOWN'
                      AND e.source = 'token_expiry')
          OR EXISTS (SELECT 1 FROM public.execution_reports r
                       WHERE r.org_id = NEW.org_id AND r.action_id = NEW.action_id AND r.late)) THEN
    RAISE EXCEPTION 'observation_after_lapse: the token of this execution lapsed before a report'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION refuse_observed_after_lapse() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER action_events_observed_after_lapse BEFORE INSERT ON "action_events"
  FOR EACH ROW EXECUTE FUNCTION refuse_observed_after_lapse();
