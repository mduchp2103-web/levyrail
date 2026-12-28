-- F16-1 (ADR-010 §2.4 point 2, "any unfinished job of any kind"). erase_account: the last body of 0115,
-- one change: a verify-only read (0152) that is queued or claimed refuses the erasure as an action's
-- job does. Before, a read under way stored its verdict and the found object's key in the erased
-- account. The read ends by itself (a locked account's reads are still claimed), so the operator waits
-- and runs the script again. A signing job still holds nothing up. Same signature, owner, SECURITY
-- DEFINER, search_path; CREATE OR REPLACE keeps the grants.
CREATE OR REPLACE FUNCTION erase_account(p_person_id uuid, p_requested_by text, p_reason text, p_dry_run boolean DEFAULT true)
RETURNS TABLE (class text, rows bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  orgs uuid[];
  o uuid;
  gone timestamptz;
  counts jsonb;
  again jsonb;
BEGIN
  IF NOT public.kill_switch_note_ok(p_requested_by, 200) OR NOT public.kill_switch_note_ok(p_reason, 200) THEN
    RAISE EXCEPTION 'erase_account: requested_by and reason are required (1 to 200 characters, not blank, no API key or long token)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'erase_account: under READ COMMITTED only' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_person_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.people p WHERE p.id = p_person_id) THEN
    RAISE EXCEPTION 'erase_account: no_such_person' USING ERRCODE = 'no_data_found';
  END IF;
  -- 0108: the roots are erasure_roots (A and B), not only A.
  SELECT coalesce(array_agg(g.id ORDER BY g.id), '{}') INTO orgs
    FROM public.organizations g
    WHERE g.id IN (SELECT r.org_id FROM public.erasure_roots(p_person_id) r)
       OR g.parent_org_id IN (SELECT r.org_id FROM public.erasure_roots(p_person_id) r);

  FOREACH o IN ARRAY orgs LOOP
    PERFORM public.erasure_lock(o);
  END LOOP;
  PERFORM 1 FROM public.people p WHERE p.id = p_person_id FOR NO KEY UPDATE;
  PERFORM 1 FROM public.organizations g WHERE g.id = ANY (orgs) ORDER BY g.id FOR NO KEY UPDATE;
  PERFORM 1 FROM public.kill_switch_locks l
    WHERE l.scope_key IN (SELECT 'org:' || x::text FROM unnest(orgs) AS x) ORDER BY l.scope_key FOR SHARE;

  -- Everything below reads after the locks.
  SELECT p.deleted_at INTO gone FROM public.people p WHERE p.id = p_person_id;
  IF gone IS NOT NULL THEN
    RETURN QUERY SELECT e.key, e.value::bigint
      FROM (SELECT q.counts FROM public.erasure_requests q WHERE q.person_id = p_person_id
            ORDER BY q.created_at DESC LIMIT 1) AS last, LATERAL jsonb_each_text(last.counts) AS e
      ORDER BY e.key;
    RETURN;
  END IF;
  IF cardinality(orgs) = 0 THEN
    RAISE EXCEPTION 'erase_account: no_such_person' USING ERRCODE = 'no_data_found';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(orgs) AS x WHERE NOT public.org_locked(x)) THEN
    RAISE EXCEPTION 'erase_account: account_not_locked' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF EXISTS (SELECT 1 FROM public.users u
              WHERE u.org_id = ANY (orgs) AND u.person_id IS NOT NULL AND u.person_id <> p_person_id) THEN
    RAISE EXCEPTION 'erase_account: refused_shared_account' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF EXISTS (SELECT 1 FROM public.legal_holds h
              WHERE h.org_id = ANY (orgs) AND h.held_from <= clock_timestamp()
                AND (h.held_until IS NULL OR h.held_until > clock_timestamp())) THEN
    RAISE EXCEPTION 'erase_account: refused_legal_hold' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF EXISTS (SELECT 1 FROM public.jobs j WHERE j.org_id = ANY (orgs) AND j.status IN ('queued', 'claimed')
                AND j.kind NOT IN ('receipt_sign', 'receipt_resign'))
     OR EXISTS (SELECT 1 FROM public.verification_jobs v WHERE v.org_id = ANY (orgs) AND v.status IN ('queued', 'claimed'))
     OR EXISTS (SELECT 1 FROM public.actions a
                 WHERE a.org_id = ANY (orgs) AND a.execution_status IN ('QUEUED', 'DISPATCHING', 'UNKNOWN')) THEN
    RAISE EXCEPTION 'erase_account: refused_active_actions' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  BEGIN
    counts := public.erasure_apply(p_person_id, orgs, p_requested_by, p_reason, '{}'::jsonb);
    RAISE EXCEPTION 'erase_account: counted' USING ERRCODE = 'LRE02';
  EXCEPTION WHEN SQLSTATE 'LRE02' THEN
    NULL;
  END;
  IF NOT p_dry_run THEN
    again := public.erasure_apply(p_person_id, orgs, p_requested_by, p_reason, counts);
    IF again IS DISTINCT FROM counts THEN
      RAISE EXCEPTION 'erase_account: the counted and the real pass differ' USING ERRCODE = 'internal_error';
    END IF;
  END IF;
  RETURN QUERY SELECT e.key, e.value::bigint FROM jsonb_each_text(counts) AS e ORDER BY e.key;
END
$$;
--> statement-breakpoint
-- F16-42 (ADR-008 §2.2, "the active version at that moment"). check_action_policy_current: the last body
-- of 0107, one change: the org's head is read FOR NO KEY UPDATE. A publish (stamp_policy, 0031, which updates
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
--> statement-breakpoint
-- F13-14 (f2 spec §6: a chat is "refused when it is chosen and again when it is used").
-- claim_chat_deliveries: the last body of 0102, one change (a branch more): an alert to a chat whose every link of
-- this org is withdrawn is closed as destination_gone. Before, it went on to that chat, which another
-- org may have linked since. A chat can be chosen only while it is linked (set_notification_settings,
-- 0132) and a link's row is never deleted but by an erasure, which deletes the settings too, so no
-- other case is left. The settings row stays: a chat linked again gets the alerts again. Same
-- signature, owner, SECURITY DEFINER, search_path; CREATE OR REPLACE keeps the grants.
CREATE OR REPLACE FUNCTION claim_chat_deliveries(p_limit integer)
RETURNS TABLE (delivery_id uuid, org_id uuid, kind text, channel text, destination text,
               source_id uuid, prompt_id uuid, action_id uuid, with_buttons boolean, attempt integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  t timestamptz := clock_timestamp();
  d public.chat_deliveries%ROWTYPE;
  p public.approval_prompts%ROWTYPE;
  why text;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'claim_chat_deliveries: limit 1 to 100' USING ERRCODE = 'check_violation';
  END IF;
  FOR d IN
    SELECT x.* FROM public.chat_deliveries x
     WHERE x.status IN ('pending', 'retry') AND x.next_attempt_at <= t
     ORDER BY x.next_attempt_at, x.id
     LIMIT p_limit
     FOR UPDATE OF x SKIP LOCKED
  LOOP
    why := NULL;
    p := NULL;
    IF d.expires_at <= t THEN
      why := 'expired';
    ELSIF public.org_locked(d.org_id) THEN
      why := 'account_locked';
    ELSIF d.channel IN ('telegram', 'slack') AND NOT coalesce(
            (SELECT s.chat_enabled FROM public.notification_settings s WHERE s.org_id = d.org_id), false) THEN
      why := 'chat_off';
    ELSIF d.kind = 'approval_pending' THEN
      SELECT x.* INTO p FROM public.approval_prompts x
       WHERE x.id = d.prompt_id AND x.org_id = d.org_id;
      IF NOT EXISTS (SELECT 1 FROM public.actions a
                      WHERE a.id = p.action_id AND a.org_id = d.org_id
                        AND a.authorization_status = 'PENDING') THEN
        why := 'not_pending';
      ELSIF NOT EXISTS (SELECT 1 FROM public.chat_identities i
                         WHERE i.id = p.identity_id AND i.org_id = d.org_id AND i.state = 'live'
                           AND i.provider = d.channel AND i.destination = d.destination) THEN
        why := 'destination_gone';
      END IF;
    ELSIF d.kind = 'chat_linked' THEN
      -- 0102
      IF NOT EXISTS (SELECT 1 FROM public.chat_identities i
                       JOIN public.users u ON u.id = i.user_id AND u.org_id = i.org_id
                       JOIN public.people q ON q.id = u.person_id
                      WHERE i.id = d.source_id AND i.org_id = d.org_id AND i.state = 'live'
                        AND d.channel = 'email' AND q.deleted_at IS NULL
                        AND q.email = d.destination) THEN
        why := 'destination_gone';
      END IF;
    ELSIF NOT EXISTS (SELECT 1 FROM public.notification_destinations n
                       WHERE n.org_id = d.org_id AND n.channel = d.channel
                         AND n.destination = d.destination AND n.enabled
                         AND d.kind = ANY (n.events)) THEN
      why := 'destination_gone';
    ELSIF (SELECT NOT coalesce(bool_or(i.state = 'live'), true) FROM public.chat_identities i
            WHERE i.org_id = d.org_id AND i.provider = d.channel AND i.destination = d.destination) THEN
      -- F13-14: this chat was linked to the org, and no link of it is live now.
      why := 'destination_gone';
    END IF;
    IF why IS NOT NULL THEN
      UPDATE public.chat_deliveries x
         SET status = 'failed', failure_reason = why, finished_at = t
       WHERE x.id = d.id;
      CONTINUE;
    END IF;
    -- Hard rule 5: the attempt is on record before the call is made.
    UPDATE public.chat_deliveries x
       SET status = 'unknown', failure_reason = 'no_answer_recorded',
           attempt = x.attempt + 1, claimed_at = t
     WHERE x.id = d.id;
    delivery_id := d.id; org_id := d.org_id; kind := d.kind; channel := d.channel;
    destination := d.destination; source_id := d.source_id; prompt_id := d.prompt_id;
    action_id := p.action_id; with_buttons := p.with_buttons; attempt := d.attempt + 1;
    RETURN NEXT;
  END LOOP;
END
$$;
