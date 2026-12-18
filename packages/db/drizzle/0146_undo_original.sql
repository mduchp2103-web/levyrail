-- Undo an action, database part 1b (ADR-020 §2.2 items 1-2, §2.3, §2.4; §6 item 1), on the
-- columns of 0145:
-- * at insert, the original (read FOR UPDATE) must have execution SUCCEEDED and not be an undo
--   itself, the undo's scope must equal the original's, and its policy decision is never ALLOW;
-- * at most one live undo per action (actions_one_live_undo).
CREATE UNIQUE INDEX "actions_one_live_undo" ON "actions" USING btree ("undoes_action_id") WHERE "actions"."undoes_action_id" IS NOT NULL
    AND "actions"."authorization_status" IN ('PENDING', 'AUTHORIZED')
    AND "actions"."execution_status" <> 'FAILED';
--> statement-breakpoint
-- ADR-020 §2.1, §2.2 items 1-2, §2.4: an undo is checked against its original, read FOR UPDATE
-- in the inserting transaction and only in the undo's own org. The original's state cannot
-- change under the check; a second proposal for the same original waits here and is then
-- decided by actions_one_live_undo. The type is not checked here (the reverse type is the
-- adapter's, §3); the propose function adds the checks of §2.2 items 3-5.
CREATE FUNCTION check_action_undo() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o public.actions%ROWTYPE;
BEGIN
  SELECT * INTO o FROM public.actions a
   WHERE a.id = NEW.undoes_action_id AND a.org_id = NEW.org_id
   -- FOR UPDATE as ADR-020 §2.2 names it: it also holds back rows that reference the original
   -- (their FOR KEY SHARE), so the propose transaction stays short.
   FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM public.reject_cross_org('undoes_action_id');
  END IF;
  IF o.execution_status IS DISTINCT FROM 'SUCCEEDED' THEN
    RAISE EXCEPTION 'actions: an undo needs an original whose execution SUCCEEDED (it is %)',
      o.execution_status USING ERRCODE = 'check_violation';
  END IF;
  IF o.undoes_action_id IS NOT NULL THEN
    RAISE EXCEPTION 'actions: an undo cannot be undone' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.agent_id, NEW.api_key_id, NEW.sandbox, NEW.execution_mode, NEW.target_kind)
       IS DISTINCT FROM (o.agent_id, o.api_key_id, o.sandbox, o.execution_mode, o.target_kind)
     OR (o.site_id IS NOT NULL AND NEW.site_id IS DISTINCT FROM o.site_id) THEN
    RAISE EXCEPTION 'actions: an undo has the agent, key, sandbox flag, execution mode, target kind and site of its original'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.policy_decision = 'ALLOW' THEN
    RAISE EXCEPTION 'actions: an undo always needs approval; its policy decision cannot be ALLOW'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION check_action_undo() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER actions_undo_original BEFORE INSERT ON "actions"
  FOR EACH ROW WHEN (NEW.undoes_action_id IS NOT NULL) EXECUTE FUNCTION check_action_undo();
