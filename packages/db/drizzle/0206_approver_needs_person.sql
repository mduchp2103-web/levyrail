-- R6-14d (medium). `find_api_key` and `resolve_session` (0109) read a users row with no person as
-- `viewer`. The approval trigger read only `users.role`, so such a row with role `owner` (the
-- column default) could approve through a key while the policy and the switch answered 403. The
-- trigger now reads the person in the same way: a row with no person is a viewer and decides
-- nothing. Otherwise unchanged from 0110: the erasure gate first, then the users row FOR SHARE.
CREATE OR REPLACE FUNCTION check_approver_role() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  r text;
BEGIN
  -- The org's erasure gate before the users row (ADR-017a: the gate is always the first lock).
  -- Erasure takes the gate and then updates users rows (erasure_redact); a decision that held
  -- the row and then met the gate on a later guarded write (its action_events row) would
  -- deadlock with it. The result is not read here: the guarded writes refuse an erased org.
  PERFORM public.erasure_pass(NEW.org_id);
  -- A row with no person has no role here (null), so the allow-list below refuses it.
  SELECT CASE WHEN u.person_id IS NULL THEN NULL ELSE u.role END INTO r
    FROM public.users u
   WHERE u.id = NEW.approver_user_id AND u.org_id = NEW.org_id
   FOR SHARE;
  IF r IS NULL OR r NOT IN ('owner', 'admin', 'approver') THEN
    RAISE EXCEPTION 'approvals: the approver''s role may not decide in this org'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  NEW.approver_role := r;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION check_approver_role() FROM PUBLIC;
