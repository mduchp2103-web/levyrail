-- LEV-008, ADR-005 §2.4, docs/lev-012/spec.md §5.3 (founder, 2/12/2026, #657 §4): an unlock
-- restores the customer's own org switch. set_account_lock is as 0042 except for the unlock of an
-- org whose org-switch row just before the lock row is a user's "on": after the operator's "off"
-- row it writes an "on" row that repeats that earlier row (same user, same reason), in the same
-- transaction and under the same gate. One auth_events row per org unlocked, as before; both rows
-- are returned. CREATE OR REPLACE keeps the owner and the grants of 0042 (the owner only).
CREATE OR REPLACE FUNCTION set_account_lock(p_account uuid, p_state text, p_actor_label text, p_reason text)
RETURNS SETOF public.kill_switches
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  o uuid;
  k text;
  locked boolean;
  r public.kill_switches%ROWTYPE;
  lock_seq bigint;
  prev public.kill_switches%ROWTYPE;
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
    -- 0045: the org-switch row written just before the lock row. Read before the "off" row, under
    -- the gate taken above, so no other setter of this org's switch can be in between.
    prev := NULL;
    IF p_state = 'off' THEN
      SELECT s.seq INTO lock_seq FROM public.kill_switches s
        WHERE s.scope = 'org' AND s.org_id = o ORDER BY s.seq DESC LIMIT 1;
      SELECT s.* INTO prev FROM public.kill_switches s
        WHERE s.scope = 'org' AND s.org_id = o AND s.seq < lock_seq ORDER BY s.seq DESC LIMIT 1;
    END IF;
    r := public.apply_kill_switch('org', o, NULL, p_state, 'operator', NULL, p_actor_label, p_reason);
    INSERT INTO public.auth_events (id, org_id, kind, occurred_at)
      VALUES (gen_random_uuid(), o,
              CASE p_state WHEN 'on' THEN 'account_locked' ELSE 'account_unlocked' END,
              clock_timestamp());
    RETURN NEXT r;
    -- 0045: the customer's own switch was on before the lock: it is on again, with their user and
    -- their reason, in this transaction (nobody else ever sees it off).
    -- The actor_kind test is defence in depth: today the row before a lock row is never an operator's
    -- "on" (a locked org is not locked again), and an operator's switch must never come back as a user's.
    IF p_state = 'off' AND prev.state = 'on' AND prev.actor_kind = 'user' THEN
      r := public.apply_kill_switch('org', o, NULL, 'on', 'user', prev.actor_user_id, NULL, prev.reason);
      RETURN NEXT r;
    END IF;
  END LOOP;
END
$$;
