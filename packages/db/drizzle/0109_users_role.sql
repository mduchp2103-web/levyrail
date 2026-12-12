ALTER TABLE "users" ADD COLUMN "role" text DEFAULT 'owner' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_role_known" CHECK ("users"."role" IN ('viewer', 'approver', 'admin', 'owner'));--> statement-breakpoint
-- ADR-017 §2.1, first slice (PR 1a): the role column, the guard that only the table owner sets
-- it, and the role on the two credential lookups. Every existing user becomes `owner` through the
-- column default, which is today's meaning: every user may do everything. Nothing reads the role
-- yet; the checks of §2.6, `approvals.approver_role`, `holder_person_id` and closing the parent
-- exception come in the next slices.
--
-- Account (parent) orgs: today no user is created in an org that has children. If one exists,
-- the migration stops, so that case is decided before it exists rather than guessed (§2.1).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.users u
             WHERE EXISTS (SELECT 1 FROM public.organizations c WHERE c.parent_org_id = u.org_id)) THEN
    RAISE EXCEPTION '0109: a user exists in an account org (an org with children); decide it first (ADR-017 §2.1)'
      USING ERRCODE = 'check_violation';
  END IF;
END
$$;
--> statement-breakpoint
-- Only the owner of `users` sets or changes a role: the SECURITY DEFINER functions that run as
-- the owner (sign-in, add_client_org, and set_member_role of a later slice) and migrations. The
-- runtime role may still insert a user, but only with the default `owner`, and such a row has
-- no person (0027), so it can never sign in nor count as an active owner. It is not a session
-- flag: set_config is open to every role. INVOKER on purpose, as guard_users_person (0027).
CREATE FUNCTION guard_users_role() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (TG_OP = 'INSERT' AND NEW.role IS DISTINCT FROM 'owner'
      OR TG_OP = 'UPDATE' AND NEW.role IS DISTINCT FROM OLD.role)
     AND current_user IS DISTINCT FROM (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID)
     AND (SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) IS NOT TRUE THEN
    RAISE EXCEPTION 'users: role is set only by the owner''s functions'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION guard_users_role() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER users_role_guard BEFORE INSERT OR UPDATE OF role ON "users"
  FOR EACH ROW EXECUTE FUNCTION guard_users_role();
--> statement-breakpoint
-- `users` is append-only (0013 users_append_only), which would forbid every role change, also the
-- owner's. reject_append_only_change of 0067 gains one exception, in the function every ledger
-- uses and not in a trigger beside it: an UPDATE of `users` in which `role` is the only column
-- that changes. Every other change of `users` and every DELETE is refused as before, and the
-- erasure path of 0067 is unchanged. Who may change `role` is users_role_guard's decision.
CREATE OR REPLACE FUNCTION reject_append_only_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_LEVEL = 'ROW' AND TG_OP = 'UPDATE' THEN
    IF current_setting('levyrail.erasure', true) = 'on' THEN
      IF public.erasure_change_ok(TG_TABLE_NAME::text, to_jsonb(OLD), to_jsonb(NEW)) THEN
        RETURN NEW;
      END IF;
    END IF;
    -- Nested, and read through jsonb: other tables have no `role` column.
    IF TG_TABLE_SCHEMA = 'public' AND TG_TABLE_NAME = 'users' THEN
      IF (to_jsonb(NEW) - 'role') = (to_jsonb(OLD) - 'role')
         AND (to_jsonb(NEW) -> 'role') IS DISTINCT FROM (to_jsonb(OLD) -> 'role') THEN
        RETURN NEW;
      END IF;
    END IF;
  END IF;
  RAISE EXCEPTION 'table % is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
-- resolve_session of 0030 with the role of the session's user, read with the session row on
-- every request (§2.1: no cache across requests, so a lowered role applies to the next request).
-- Both lookups fail closed (C4 7661669893): a user with no person (one the runtime role may insert,
-- with the default `owner`, 0027) reads as `viewer`, the least role, never as its stored role.
-- The return type changes, so the function is made anew with the same owner rights and grant.
DROP FUNCTION resolve_session(uuid, text);
--> statement-breakpoint
CREATE FUNCTION resolve_session(p_id uuid, p_secret_hash text)
RETURNS TABLE(org_id uuid, user_id uuid, person_id uuid, created_at timestamptz,
              expires_at timestamptz, revoked_at timestamptz, active boolean, role text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT s.org_id, s.user_id, s.person_id, s.created_at, s.expires_at, s.revoked_at,
         s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
           AND NOT EXISTS (SELECT 1 FROM public.people p
                           WHERE p.id = s.person_id AND p.deleted_at IS NOT NULL),
         CASE WHEN u.person_id IS NULL THEN 'viewer' ELSE u.role END
  FROM public.sessions s
  JOIN public.users u ON u.id = s.user_id AND u.org_id = s.org_id
  WHERE s.id = p_id AND s.secret_hash = p_secret_hash
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION resolve_session(uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION resolve_session(uuid, text) TO levyrail_app;
--> statement-breakpoint
-- find_api_key of 0094 with `role`: the role of the key's user for a person key (`viewer` when
-- that user has no person, as above), null for an agent key (an agent holds no role; its scopes are its key's). Same owner rights and grant.
DROP FUNCTION find_api_key(text);
--> statement-breakpoint
CREATE FUNCTION find_api_key(p_prefix text)
RETURNS TABLE (id uuid, org_id uuid, secret_hash text, scopes text[], revoked_at timestamptz,
               agent_id uuid, user_id uuid, locked boolean, expired boolean, sandbox boolean,
               role text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT k.id, k.org_id, k.secret_hash, k.scopes, k.revoked_at, k.agent_id, k.user_id,
         public.org_locked(k.org_id),
         k.expires_at IS NOT NULL AND k.expires_at <= statement_timestamp(),
         k.sandbox,
         (SELECT CASE WHEN u.person_id IS NULL THEN 'viewer' ELSE u.role END
            FROM public.users u WHERE u.id = k.user_id AND u.org_id = k.org_id)
  FROM public.api_keys k WHERE k.prefix = p_prefix
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION find_api_key(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION find_api_key(text) TO levyrail_app;
