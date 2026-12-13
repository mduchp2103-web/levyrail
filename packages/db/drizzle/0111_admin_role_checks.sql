-- ADR-017 §2.6, slice 1c: the admin-only writes. The acting user must be a user of exactly the
-- row's org with role owner or admin; its users row is taken FOR SHARE, so a concurrent change of
-- role waits for the write or the write waits for it. Allow-list only: a role added later is
-- denied until a decision adds it. The checks sit on the tables the writes land in, so every
-- writer is covered, not only the functions §2.6 names (set_kill_switch writes kill_switches,
-- set_wallet_limit writes wallet_limit_events, routes/resolution.ts writes action_events).
CREATE FUNCTION check_admin_actor() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  uid uuid := (to_jsonb(NEW) ->> TG_ARGV[0])::uuid;
  r text;
BEGIN
  SELECT u.role INTO r FROM public.users u
   WHERE u.id = uid AND u.org_id = NEW.org_id
   FOR SHARE;
  IF r IS NULL OR r NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION '%: only an owner or admin of this org may do this', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION check_admin_actor() FROM PUBLIC;
--> statement-breakpoint
-- Policy: a new version (check_policy_own_org already requires the author's own org).
CREATE TRIGGER policies_admin_role BEFORE INSERT ON policies
  FOR EACH ROW EXECUTE FUNCTION check_admin_actor('created_by_user_id');
--> statement-breakpoint
-- Kill switch: a person's switch. The operator's and the system's rows name no user.
CREATE TRIGGER kill_switches_admin_role BEFORE INSERT ON kill_switches
  FOR EACH ROW WHEN (NEW.actor_kind = 'user')
  EXECUTE FUNCTION check_admin_actor('actor_user_id');
--> statement-breakpoint
-- Wallet limits: every change writes one event with its actor (0081).
CREATE TRIGGER wallet_limit_events_admin_role BEFORE INSERT ON wallet_limit_events
  FOR EACH ROW EXECUTE FUNCTION check_admin_actor('actor_user_id');
--> statement-breakpoint
-- Manual resolution: a person moving an axis out of UNKNOWN (there is no database function
-- behind routes/resolution.ts). Agents and the system are not persons and are not checked here.
CREATE TRIGGER action_events_resolve_admin_role BEFORE INSERT ON action_events
  FOR EACH ROW WHEN (NEW.actor_kind = 'user' AND NEW.from_status = 'UNKNOWN')
  EXECUTE FUNCTION check_admin_actor('actor_id');
