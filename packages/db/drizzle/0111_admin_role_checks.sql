-- ADR-017 §2.6, slice 1c: the admin-only writes. The acting user must be a user of exactly the
-- row's org with role owner or admin; its users row is taken FOR SHARE, so a concurrent change of
-- role waits for the write or the write waits for it. Allow-list only: a role added later is
-- denied until a decision adds it. The checks sit on the tables the writes land in, so every
-- writer is covered, not only the functions §2.6 names (set_kill_switch writes kill_switches,
-- set_wallet_limit writes wallet_limit_events, routes/resolution.ts writes action_events, and
-- operator_settle_unknown, a person's settlement of an UNKNOWN cost hold, writes cost_events).
-- Each trigger is named to run after the table's own cross-org check, so a user of another org
-- still gets that check's error.
CREATE FUNCTION check_admin_actor() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  uid uuid := (to_jsonb(NEW) ->> TG_ARGV[0])::uuid;
  r text;
BEGIN
  -- The org's erasure gate before the users row, as in check_approver_role (0110): erasure takes
  -- the gate and then updates users rows, and these tables are erasure-guarded after this.
  -- Not for the kill switch: its setter never comes to the gate (its guard takes none, 0065,
  -- so a running erasure never holds up a switch), so it has no lock order to keep.
  IF TG_TABLE_NAME <> 'kill_switches' THEN
    PERFORM public.erasure_pass(NEW.org_id);
  END IF;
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
CREATE TRIGGER policies_tenant_role BEFORE INSERT ON policies
  FOR EACH ROW EXECUTE FUNCTION check_admin_actor('created_by_user_id');
--> statement-breakpoint
-- Kill switch: a person's switch. The operator's and the system's rows name no user.
CREATE TRIGGER kill_switches_tenant_role BEFORE INSERT ON kill_switches
  FOR EACH ROW WHEN (NEW.actor_kind = 'user')
  EXECUTE FUNCTION check_admin_actor('actor_user_id');
--> statement-breakpoint
-- Wallet limits: every change writes one event with its actor (0081).
CREATE TRIGGER wallet_limit_events_tenant_role BEFORE INSERT ON wallet_limit_events
  FOR EACH ROW EXECUTE FUNCTION check_admin_actor('actor_user_id');
--> statement-breakpoint
-- Manual resolution: a person moving an axis out of UNKNOWN (there is no database function
-- behind routes/resolution.ts). Agents and the system are not persons and are not checked here.
-- After action_events_apply (which refuses another org's user first); a refused exit rolls back.
CREATE TRIGGER action_events_tenant_role BEFORE INSERT ON action_events
  FOR EACH ROW WHEN (NEW.actor_kind = 'user' AND NEW.from_status = 'UNKNOWN')
  EXECUTE FUNCTION check_admin_actor('actor_id');
--> statement-breakpoint
-- Cost: a person settling an UNKNOWN hold (operator_settle_unknown, 0056) changes metered cost
-- (rule 7). After cost_events_same_org and cost_events_apply, like the others.
CREATE TRIGGER cost_events_tenant_role BEFORE INSERT ON cost_events
  FOR EACH ROW WHEN (NEW.actor_kind = 'user')
  EXECUTE FUNCTION check_admin_actor('actor_user_id');
