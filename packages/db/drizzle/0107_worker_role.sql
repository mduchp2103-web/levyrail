-- LEV-013 (issue #689), ADR-015 §2.2–§2.6 and §4 step 2: only the worker's role writes a
-- verification.
--
-- * levyrail_worker: a group role, member of levyrail_app WITH INHERIT (every tenant privilege
--   and every policy written TO levyrail_app), whose one privilege of its own is EXECUTE on
--   record_verification (0106). levyrail_app loses that EXECUTE.
-- * levyrail_app loses INSERT on verification_results; no role gains it. The function, which
--   runs as the owner, is the one writer.
-- * action_events_0_verification_writer refuses a verification event unless the inserting role
--   is the owner of record_verification, that is, unless the insert comes from inside a
--   SECURITY DEFINER function of the owner. The trigger function is SECURITY INVOKER (so that
--   current_user is the inserting role), trusts no setting, pins its search_path and names the
--   catalogs with their schema (it runs as the caller: the lesson of 0026), and is a plain
--   BEFORE ROW trigger whose name sorts before every other trigger of the table.
--   Invariant (catalog test in packages/db/test): no other SECURITY DEFINER function inserts
--   verification_results, or action_events with an axis other than the constants 'execution'
--   and 'authorization'.
-- * The three rules that ask "is this an app session" by the role's name (check_insert_visible
--   of 0019, check_policy_own_org and check_action_policy_current of 0031; bodies unchanged but
--   for the line marked 0107) give the same answer for levyrail_worker. They are SECURITY
--   DEFINER and cannot ask current_user; their session_user branch already covers a login
--   that reaches levyrail_app through levyrail_worker.
DO $$
BEGIN
  CREATE ROLE levyrail_worker NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION INHERIT;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;
--> statement-breakpoint
-- Roles belong to the cluster: a second database of it (every test database) finds the
-- membership made.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_auth_members m
                 WHERE m.roleid = 'levyrail_app'::regrole AND m.member = 'levyrail_worker'::regrole
                   AND m.inherit_option) THEN
    GRANT levyrail_app TO levyrail_worker WITH INHERIT TRUE;
  END IF;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION record_verification(uuid, uuid, jsonb, timestamptz) FROM levyrail_app;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION record_verification(uuid, uuid, jsonb, timestamptz) TO levyrail_worker;
--> statement-breakpoint
REVOKE INSERT ON "verification_results" FROM levyrail_app;
--> statement-breakpoint
CREATE FUNCTION guard_verification_writer() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.axis = 'verification'
     AND current_user IS DISTINCT FROM (
       SELECT pg_catalog.pg_get_userbyid(p.proowner) FROM pg_catalog.pg_proc p
       WHERE p.oid = 'public.record_verification(uuid,uuid,jsonb,timestamptz)'::pg_catalog.regprocedure) THEN
    RAISE EXCEPTION 'action_events: a verification event is written by record_verification only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION guard_verification_writer() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER action_events_0_verification_writer BEFORE INSERT ON "action_events"
  FOR EACH ROW EXECUTE FUNCTION guard_verification_writer();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION check_insert_visible() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (pg_catalog.current_setting('role') IN ('levyrail_app', 'levyrail_worker') -- 0107
      OR EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname = session_user
                   AND NOT r.rolsuper AND NOT r.rolbypassrls
                   AND pg_has_role(session_user, 'levyrail_app', 'MEMBER')))
     AND app_org_visible(NEW.org_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'new row violates row-level security policy for table "%"', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION check_policy_own_org() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (pg_catalog.current_setting('role') IN ('levyrail_app', 'levyrail_worker') -- 0107
      OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = session_user
                   AND NOT r.rolsuper AND NOT r.rolbypassrls
                   AND pg_catalog.pg_has_role(session_user, 'levyrail_app', 'MEMBER')))
     AND NEW.org_id IS DISTINCT FROM public.app_current_org_id() THEN
    RAISE EXCEPTION 'new row violates row-level security policy for table "%"', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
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
       (SELECT h.version FROM public.policy_heads h WHERE h.org_id = NEW.org_id) THEN
    RAISE EXCEPTION 'actions: policy_version is not the current policy version of the organization'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
