ALTER TABLE "chat_deliveries" DROP CONSTRAINT "chat_deliveries_kind_known";--> statement-breakpoint
ALTER TABLE "chat_deliveries" ADD CONSTRAINT "chat_deliveries_kind_known" CHECK ("chat_deliveries"."kind" IN ('approval_pending', 'anomaly_alert', 'kill_switch_on', 'verification_mismatch', 'chat_linked'));--> statement-breakpoint
-- Hand-written from here. F2-c3 (docs/debut/f2-chat-approval-spec.md §2 step 4; interface on
-- #278 7581052496, C2 7581188837): when a person confirms a chat account, a notice goes to that
-- person's own sign-in address, so a link made by someone else at their keyboard does not pass
-- unseen. The notice is one row of the chat queue of 0077/0078:
--   kind chat_linked, channel email, destination = the address of the user's person,
--   source_id = the identity, due at once, expires after one hour.
-- * confirm_chat_identity (body of 0074, the insert is marked 0102) writes it in the transaction
--   that makes the identity live. A user with no person, or whose person is deleted, gets none:
--   there is no address that is theirs. The answer of the function is unchanged.
-- * claim_chat_deliveries (body of 0078, the branch is marked 0102) sends it only while the
--   identity is still live and the address is still that person's; otherwise the row is closed
--   `destination_gone`. It is an e-mail, so the org's chat switch does not stop it; a locked
--   org and an expired row are closed as every other kind.
-- * No new table and no new grant: erasure already deletes the orgs' chat_deliveries (0077).
CREATE OR REPLACE FUNCTION confirm_chat_identity(p_user uuid, p_identity uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org uuid := public.app_current_org_id();
  t timestamptz := clock_timestamp();
BEGIN
  IF org IS NULL THEN RETURN 'not_found'; END IF;
  BEGIN
    UPDATE public.chat_identities i SET state = 'live', confirmed_at = t
      WHERE i.id = p_identity AND i.user_id = p_user AND i.org_id = org AND i.state = 'pending'
        AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = i.user_id AND u.org_id = org);
  EXCEPTION WHEN unique_violation THEN
    RETURN 'conflict';
  END;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  -- 0102
  INSERT INTO public.chat_deliveries
      (id, org_id, kind, channel, destination, source_id, prompt_id, status, attempt,
       created_at, expires_at, next_attempt_at)
    SELECT gen_random_uuid(), org, 'chat_linked', 'email', q.email, p_identity, NULL,
           'pending', 0, t, t + interval '1 hour', t
      FROM public.users u JOIN public.people q ON q.id = u.person_id
     WHERE u.id = p_user AND u.org_id = org AND q.deleted_at IS NULL
       AND q.email ~ '^[!-~]{1,254}$'
    ON CONFLICT (kind, source_id, channel, destination) DO NOTHING;
  RETURN 'live';
END
$$;
--> statement-breakpoint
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
