-- Hand-written, first (the pattern of 0112): ADD COLUMN and CREATE TRIGGER need ACCESS EXCLUSIVE on
-- organizations. Waiting for it would queue every later writer behind the migration, and a writer
-- that holds an organization row and then inserts an organization (a signup) would then be in a
-- wait-for cycle with it. Each try takes the lock with NOWAIT, so this migration never waits and
-- no writer is a deadlock victim; after 100 tries (about 10 s) the run rolls back ("busy": safe to
-- rerun). Adding a column with a constant default rewrites nothing, so the lock is held briefly.
DO $$
DECLARE
  tries integer := 0;
BEGIN
  LOOP
    BEGIN
      LOCK TABLE organizations IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      tries := tries + 1;
      IF tries >= 100 THEN
        RAISE EXCEPTION '0116: organizations stayed busy for % tries; rerun later', tries
          USING ERRCODE = 'lock_not_available';
      END IF;
      PERFORM pg_sleep(0.05 + random() * 0.1);
    END;
  END LOOP;
END
$$;
--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "internal" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- ADR-022 §2.4 (PR 2a): `internal` marks Levyrail's own demo account and staging seeds, which the
-- public numbers leave out. Only the owner of `organizations` sets it (the ops script runs as the
-- owner) or a superuser. Any role may still insert an org with the default `false`, as sign-up and
-- the tests do. INVOKER on purpose: a definer guard would always see the owner (as
-- guard_users_role, 0109). Refusing "the app role" would let the worker, which inherits it, and
-- any later role through (C4 n1, S1).
CREATE FUNCTION guard_organizations_internal() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (TG_OP = 'INSERT' AND NEW.internal IS DISTINCT FROM false
      OR TG_OP = 'UPDATE' AND NEW.internal IS DISTINCT FROM OLD.internal)
     AND current_user IS DISTINCT FROM (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID)
     AND (SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) IS NOT TRUE THEN
    RAISE EXCEPTION 'organizations: internal is set only by the table owner'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION guard_organizations_internal() FROM PUBLIC;
--> statement-breakpoint
-- A column trigger does not fire when another BEFORE trigger changes `internal` without naming it:
-- no other BEFORE trigger on organizations may change it (org-internal.pg.test.ts pins the list).
CREATE TRIGGER organizations_internal_guard BEFORE INSERT OR UPDATE OF internal ON "organizations"
  FOR EACH ROW EXECUTE FUNCTION guard_organizations_internal();
