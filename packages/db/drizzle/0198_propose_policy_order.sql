-- F16-42 (ADR-008 §2.2, "the active version at that moment"). check_action_policy_current: the body of
-- 0107 with one change: the org's head is read FOR NO KEY UPDATE. A publish (stamp_policy, 0031, which updates
-- that row) and a proposal of the same org now happen one after the other: the action is committed
-- before the new version is, or it is refused and decided again under the new version (the retry of
-- propose is there already). Not FOR SHARE: share locks pass a publish that waits, so a busy agent
-- could hold a stricter policy off. The proposals of one org follow each other already, on the row of
-- the day's usage (take_action_quota, taken just before the insert). An org's very first publish has
-- no row to lock: a proposal under way then stays "no policy", which asks for an approval. Same
-- signature, owner, SECURITY DEFINER, search_path; CREATE OR REPLACE keeps the grants.
CREATE OR REPLACE FUNCTION check_action_policy_current() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (pg_catalog.current_setting('role') IN ('levyrail_app', 'levyrail_worker') -- 0107
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = session_user
                   AND NOT r.rolsuper AND NOT r.rolbypassrls
                   AND pg_catalog.pg_has_role(session_user, 'levyrail_app', 'MEMBER')))
     AND public.app_org_visible(NEW.org_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'new row violates row-level security policy for table "%"', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.policy_version IS DISTINCT FROM
       (SELECT h.version FROM public.policy_heads h WHERE h.org_id = NEW.org_id FOR NO KEY UPDATE) THEN
    RAISE EXCEPTION 'actions: policy_version is not the current policy version of the organization'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
