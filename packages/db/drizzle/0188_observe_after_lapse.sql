-- Hand-written. F12-2 (ADR-006 amendment): a delegated execution that went UNKNOWN because its
-- token expired or was revoked (a kill switch revokes it) never leaves UNKNOWN by observation.
-- The guard of 0080 (apply_action_event) still decides every other transition; this one only
-- refuses UNKNOWN -> SUCCEEDED by `reconcile` for such an execution. It stays for a manual check.
CREATE FUNCTION refuse_observed_after_lapse() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.axis = 'execution' AND NEW.to_status = 'SUCCEEDED' AND NEW.source = 'reconcile'
     AND EXISTS (SELECT 1 FROM public.actions a
                   WHERE a.id = NEW.action_id AND a.org_id = NEW.org_id
                     AND a.execution_mode = 'delegated')
     AND EXISTS (SELECT 1 FROM public.action_events e
                   WHERE e.org_id = NEW.org_id AND e.action_id = NEW.action_id
                     AND e.axis = 'execution' AND e.to_status = 'UNKNOWN'
                     AND e.reason IN ('token_expired', 'token_revoked')) THEN
    RAISE EXCEPTION 'observation_after_lapse: the token of this execution lapsed unused'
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
