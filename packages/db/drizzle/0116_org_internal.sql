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
CREATE TRIGGER organizations_internal_guard BEFORE INSERT OR UPDATE OF internal ON "organizations"
  FOR EACH ROW EXECUTE FUNCTION guard_organizations_internal();
