-- F13-14 (f2 spec §6: a chat is "refused when it is chosen and again when it is used").
-- claim_chat_deliveries: the body of 0102 with one branch more: an alert to a chat whose every link of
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
