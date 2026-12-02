-- LEV-008 / LEV-012 (ADR-005 §2.4, issue #191 point 9; docs/lev-012/spec.md §5.3): the account lock.
-- A locked org is an org whose latest org-scope kill switch row is "on" and written by the
-- operator. Founder, 2/12/2026 (#278): the one merged case that refused such a row is changed.
-- * kill_switches_scope_shape: an org row may be the operator's; api_key stays user only.
-- * org_locked(): internal. lock_account() / unlock_account(): the owner only (no operator role
--   yet, as set_global_kill_switch); one row per org of the account plus an auth_events row.
-- * apply_kill_switch (otherwise as 0039): a user's change of a locked org's switch raises LRW02
--   (account_locked); the operator's "on" is written also over the customer's own "on".
-- * The operator's reason and label never reach a tenant: a RESTRICTIVE policy hides the
--   operator's rows from the runtime role (the permissive policy of 0037 is unchanged), and
--   kill_switch_state() gives the state of each switch of a visible org without them.
ALTER TABLE "kill_switches" DROP CONSTRAINT "kill_switches_scope_shape";--> statement-breakpoint
ALTER TABLE "kill_switches" ADD CONSTRAINT "kill_switches_scope_shape" CHECK (CASE "kill_switches"."scope"
        WHEN 'global' THEN num_nonnulls("kill_switches"."org_id", "kill_switches"."api_key_id") = 0 AND "kill_switches"."actor_kind" = 'operator'
        WHEN 'org' THEN "kill_switches"."org_id" IS NOT NULL AND "kill_switches"."api_key_id" IS NULL AND "kill_switches"."actor_kind" IN ('user', 'operator')
        WHEN 'api_key' THEN num_nulls("kill_switches"."org_id", "kill_switches"."api_key_id") = 0 AND "kill_switches"."actor_kind" = 'user'
        ELSE false END);
--> statement-breakpoint
-- AND-ed with kill_switches_read (0037): of the org and key rows that policy shows, only those a
-- user wrote. Global rows are left to the permissive policy alone (which shows none), so a
-- permissive policy opened by mistake still shows the operator's global row to rls-smoke's
-- visibility sweep (infra/test/rls-smoke.pg.test.ts): this policy must not mask that fault.
CREATE POLICY kill_switches_read_user_rows ON "kill_switches" AS RESTRICTIVE FOR SELECT TO levyrail_app
  USING (scope = 'global' OR actor_kind = 'user');
--> statement-breakpoint
-- Internal: is the org locked? VOLATILE, so under READ COMMITTED each call reads a fresh snapshot.
CREATE FUNCTION org_locked(p_org uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RETURN coalesce((SELECT s.state = 'on' AND s.actor_kind = 'operator'
                     FROM public.kill_switches s WHERE s.scope = 'org' AND s.org_id = p_org
                     ORDER BY s.seq DESC LIMIT 1), false);
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION apply_kill_switch(p_scope text, p_org uuid, p_api_key uuid, p_state text,
  p_actor_kind text, p_actor_user uuid, p_actor_label text, p_reason text)
RETURNS public.kill_switches
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  lock_key text := CASE WHEN p_scope = 'global' THEN 'global' ELSE 'org:' || p_org::text END;
  cur public.kill_switches%ROWTYPE;
BEGIN
  IF p_state IS NULL OR p_state NOT IN ('on', 'off') THEN
    RAISE EXCEPTION 'kill switch: state is on or off' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT public.kill_switch_note_ok(p_reason, 500) THEN
    RAISE EXCEPTION 'kill switch: a reason is required: 1 to 500 characters, not blank, no API key or long token'
      USING ERRCODE = 'check_violation';
  END IF;
  IF p_actor_kind = 'operator' AND NOT public.kill_switch_note_ok(p_actor_label, 200) THEN
    RAISE EXCEPTION 'kill switch: an operator label is required: 1 to 200 characters, not blank, no API key or long token'
      USING ERRCODE = 'check_violation';
  END IF;
  IF public.kill_switch_passed() THEN
    -- Its hold row against a setter's gate is the cycle the single pass avoids (review of #496, F2).
    RAISE EXCEPTION 'kill switch: a switch is not set in a transaction that made a guarded insert'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'kill switch: a switch is set under READ COMMITTED only'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO public.kill_switch_locks (scope_key) VALUES (lock_key) ON CONFLICT DO NOTHING;
  INSERT INTO public.kill_switch_gates (scope_key) VALUES (lock_key) ON CONFLICT DO NOTHING;
  -- The gate first, kept to commit: from here on no new guarded insert of this scope gets
  -- through. Then the hold row: waits only for the inserts that already hold it shared.
  PERFORM 1 FROM public.kill_switch_gates g WHERE g.scope_key = lock_key FOR UPDATE;
  PERFORM 1 FROM public.kill_switch_locks l WHERE l.scope_key = lock_key FOR UPDATE;
  -- One branch per scope, with plain equalities: each reads the end of one index range
  -- (IS NOT DISTINCT FROM would scan every org's history while the lock is held).
  IF p_scope = 'global' THEN
    SELECT s.* INTO cur FROM public.kill_switches s WHERE s.scope = 'global'
      ORDER BY s.seq DESC LIMIT 1;
  ELSIF p_scope = 'org' THEN
    SELECT s.* INTO cur FROM public.kill_switches s WHERE s.scope = 'org' AND s.org_id = p_org
      ORDER BY s.seq DESC LIMIT 1;
  ELSE
    SELECT s.* INTO cur FROM public.kill_switches s
      WHERE s.scope = 'api_key' AND s.org_id = p_org AND s.api_key_id = p_api_key
      ORDER BY s.seq DESC LIMIT 1;
  END IF;
  -- 0042: a user cannot change the org switch of a locked org, on or off (ADR-005 §2.4). Checked
  -- here, under the switch's locks, so it cannot race with lock_account.
  IF p_scope = 'org' AND p_actor_kind = 'user' AND cur.state = 'on' AND cur.actor_kind = 'operator' THEN
    RAISE EXCEPTION 'account_locked: the organization is locked by the operator'
      USING ERRCODE = 'LRW02';
  END IF;
  -- 0042: the operator's "on" is written also over the customer's own "on": without that row
  -- the org would be stopped but not locked.
  IF coalesce(cur.state, 'off') = p_state
     AND NOT (p_scope = 'org' AND p_actor_kind = 'operator' AND p_state = 'on'
              AND cur.actor_kind = 'user') THEN
    RETURN cur;
  END IF;
  INSERT INTO public.kill_switches
      (id, scope, org_id, api_key_id, state, actor_kind, actor_user_id, actor_label, reason)
    VALUES (gen_random_uuid(), p_scope, p_org, p_api_key, p_state, p_actor_kind, p_actor_user,
            p_actor_label, p_reason)
    RETURNING * INTO cur;
  RETURN cur;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION set_kill_switch(p_scope text, p_api_key uuid, p_state text, p_actor_user uuid,
  p_reason text)
RETURNS TABLE (id uuid, scope text, org_id uuid, api_key_id uuid, state text, actor_kind text,
  actor_user_id uuid, actor_label text, reason text, occurred_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  o uuid := public.app_current_org_id();
  r public.kill_switches%ROWTYPE;
BEGIN
  IF o IS NULL OR NOT EXISTS (SELECT 1 FROM public.organizations g WHERE g.id = o) THEN
    RAISE EXCEPTION 'kill switch: no organization in this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (p_scope = 'org' AND p_api_key IS NULL) OR (p_scope = 'api_key' AND p_api_key IS NOT NULL) THEN
    NULL;
  ELSE
    RAISE EXCEPTION 'kill switch: scope is org (no key) or api_key (with a key)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_actor_user AND u.org_id = o) THEN
    RAISE EXCEPTION 'kill switch: the actor is not a user of the organization of this session'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_api_key IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.api_keys k WHERE k.id = p_api_key AND k.org_id = o) THEN
    RAISE EXCEPTION 'kill switch: api key not found' USING ERRCODE = 'no_data_found';
  END IF;
  r := public.apply_kill_switch(p_scope, o, p_api_key, p_state, 'user', p_actor_user, NULL, p_reason);
  -- 0042: the current row can be the operator's (an "off" asked after an unlock): its label and
  -- reason are the operator's own and never leave (ADR-008 §2.5).
  RETURN QUERY SELECT r.id, r.scope, r.org_id, r.api_key_id, r.state, r.actor_kind,
    r.actor_user_id,
    CASE WHEN r.actor_kind = 'operator' THEN NULL ELSE r.actor_label END,
    CASE WHEN r.actor_kind = 'operator' THEN 'set by the operator' ELSE r.reason END,
    r.occurred_at;
END
$$;
--> statement-breakpoint
-- Internal: lock (p_state 'on') or unlock ('off') the org named and every org directly under it,
-- in id order. Per org: the gate first (as apply_kill_switch, which takes it again), so "was a
-- row written by this call" is decided under the lock. Lock: every org not already locked.
-- Unlock: every org that is locked, and no other (a customer's own switch is not the operator's
-- to turn off). Each written row comes with its auth_events row. Returns the rows written.
CREATE FUNCTION set_account_lock(p_account uuid, p_state text, p_actor_label text, p_reason text)
RETURNS SETOF public.kill_switches
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid;
  k text;
  locked boolean;
  r public.kill_switches%ROWTYPE;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'account lock: set under READ COMMITTED only'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_account IS NULL OR NOT EXISTS (SELECT 1 FROM public.organizations g WHERE g.id = p_account) THEN
    RAISE EXCEPTION 'account lock: organization not found' USING ERRCODE = 'no_data_found';
  END IF;
  FOR o IN SELECT g.id FROM public.organizations g
            WHERE g.id = p_account OR g.parent_org_id = p_account ORDER BY g.id LOOP
    k := 'org:' || o::text;
    INSERT INTO public.kill_switch_locks (scope_key) VALUES (k) ON CONFLICT DO NOTHING;
    INSERT INTO public.kill_switch_gates (scope_key) VALUES (k) ON CONFLICT DO NOTHING;
    PERFORM 1 FROM public.kill_switch_gates g WHERE g.scope_key = k FOR UPDATE;
    locked := public.org_locked(o);
    -- Reason and label are checked by apply_kill_switch; an org that needs no row is skipped
    -- only after one org was written or checked, so validate once up front as well.
    IF locked = (p_state = 'on') THEN
      IF NOT public.kill_switch_note_ok(p_reason, 500) OR NOT public.kill_switch_note_ok(p_actor_label, 200) THEN
        RAISE EXCEPTION 'account lock: a reason (1 to 500 characters) and an operator label (1 to 200) are required, not blank, no API key or long token'
          USING ERRCODE = 'check_violation';
      END IF;
      CONTINUE;
    END IF;
    r := public.apply_kill_switch('org', o, NULL, p_state, 'operator', NULL, p_actor_label, p_reason);
    INSERT INTO public.auth_events (id, org_id, kind, occurred_at)
      VALUES (gen_random_uuid(), o,
              CASE p_state WHEN 'on' THEN 'account_locked' ELSE 'account_unlocked' END,
              clock_timestamp());
    RETURN NEXT r;
  END LOOP;
END
$$;
--> statement-breakpoint
CREATE FUNCTION lock_account(p_account uuid, p_actor_label text, p_reason text)
RETURNS SETOF public.kill_switches
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT * FROM public.set_account_lock(p_account, 'on', p_actor_label, p_reason)
$$;
--> statement-breakpoint
CREATE FUNCTION unlock_account(p_account uuid, p_actor_label text, p_reason text)
RETURNS SETOF public.kill_switches
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT * FROM public.set_account_lock(p_account, 'off', p_actor_label, p_reason)
$$;
--> statement-breakpoint
-- What a tenant may know of its switches (ADR-008 §2.5): the latest row of the org switch and
-- of each key switch of an org it can see: state and time, never a reason, a label or an actor.
-- The latest row may be one the tenant cannot read (the operator's), so the table alone no
-- longer tells the state. An org the session cannot see is refused, as kill_switch_covers.
CREATE FUNCTION kill_switch_state(p_org uuid)
RETURNS TABLE (scope text, api_key_id uuid, state text, since timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF public.app_org_visible(p_org) IS NOT TRUE THEN
    RAISE EXCEPTION 'kill switch: organization not visible' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY SELECT DISTINCT ON (s.scope, s.api_key_id) s.scope, s.api_key_id, s.state, s.occurred_at
    FROM public.kill_switches s
    WHERE s.org_id = p_org AND s.scope IN ('org', 'api_key')
    ORDER BY s.scope, s.api_key_id, s.seq DESC;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION org_locked(uuid), set_account_lock(uuid, text, text, text),
  lock_account(uuid, text, text), unlock_account(uuid, text, text), kill_switch_state(uuid)
  FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION kill_switch_state(uuid) TO levyrail_app;
