-- R7-9: the orgs take turns in the three mail and chat queues (amends 0200, 0103 and 0172). They were first
-- in, first out over all orgs, so one org's many alerts held back the one approval another org waits for,
-- which may expire meanwhile. Now a pass takes the oldest of each org, then the second of each, and so on.
-- The order of the orgs is drawn anew at each claim: by age, with more waiting orgs than a pass has places,
-- the oldest queues would take every pass. A client's confirmation mail is claimed one at a time: it is the
-- oldest of the org whose last mail was taken, or ended unsent, longest ago, an org with none first; a mail
-- that was provably not sent and waits again is not counted. Within an org the oldest is first, as before. What is done with a row, the locks and the grants are those of before (REPLACE).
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
      JOIN (SELECT y.id, pg_catalog.md5(y.org_id::text || t::text) AS draw, pg_catalog.row_number() OVER (
                     PARTITION BY y.org_id ORDER BY y.next_attempt_at, y.id) AS turn
              FROM public.chat_deliveries y WHERE y.status IN ('pending', 'retry') AND y.next_attempt_at <= t) q ON q.id = x.id
     WHERE x.status IN ('pending', 'retry') AND x.next_attempt_at <= t
     ORDER BY q.turn, q.draw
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
--> statement-breakpoint
CREATE OR REPLACE FUNCTION claim_chat_prompt_edits(p_limit integer)
RETURNS TABLE (edit_id uuid, org_id uuid, channel text, destination text,
               provider_message_id text, action_id uuid, attempt integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  t timestamptz := clock_timestamp();
  e public.chat_prompt_edits%ROWTYPE;
  d public.chat_deliveries%ROWTYPE;
  why text;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'claim_chat_prompt_edits: limit 1 to 100' USING ERRCODE = 'check_violation';
  END IF;
  FOR e IN
    SELECT x.* FROM public.chat_prompt_edits x
      JOIN (SELECT y.id, pg_catalog.md5(y.org_id::text || t::text) AS draw, pg_catalog.row_number() OVER (
                     PARTITION BY y.org_id ORDER BY y.next_attempt_at, y.id) AS turn
              FROM public.chat_prompt_edits y WHERE y.status = 'pending' AND y.next_attempt_at <= t) q ON q.id = x.id
     WHERE x.status = 'pending' AND x.next_attempt_at <= t
     ORDER BY q.turn, q.draw
     LIMIT p_limit
     FOR UPDATE OF x SKIP LOCKED
  LOOP
    why := NULL;
    SELECT x.* INTO d FROM public.chat_deliveries x WHERE x.id = e.delivery_id AND x.org_id = e.org_id;
    IF e.created_at + interval '24 hours' <= t THEN
      why := 'expired';
    ELSIF e.attempt >= 5 THEN
      why := 'retries_exhausted';
    ELSIF public.org_locked(e.org_id) THEN
      why := 'account_locked';
    ELSIF NOT coalesce(
            (SELECT s.chat_enabled FROM public.notification_settings s WHERE s.org_id = e.org_id), false) THEN
      why := 'chat_off';
    ELSIF NOT EXISTS (SELECT 1 FROM public.approval_prompts p
                        JOIN public.chat_identities i ON i.id = p.identity_id AND i.org_id = p.org_id
                       WHERE p.id = d.prompt_id AND p.org_id = e.org_id AND i.state = 'live'
                         AND i.provider = d.channel AND i.destination = d.destination) THEN
      why := 'destination_gone';
    END IF;
    IF why IS NOT NULL THEN
      UPDATE public.chat_prompt_edits x
         SET status = 'failed', failure_reason = why, finished_at = t
       WHERE x.id = e.id;
      CONTINUE;
    END IF;
    UPDATE public.chat_prompt_edits x
       SET attempt = x.attempt + 1, next_attempt_at = t + interval '2 minutes'
     WHERE x.id = e.id;
    edit_id := e.id; org_id := e.org_id; channel := d.channel; destination := d.destination;
    provider_message_id := d.provider_message_id; action_id := e.action_id; attempt := e.attempt + 1;
    RETURN NEXT;
  END LOOP;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION claim_confirmation_mail(p_token_hash text)
RETURNS TABLE (outcome text, request_id uuid, org_id uuid, attempt integer, email text, agency_name text,
               withdraws boolean, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  m public.confirmation_request_mails%ROWTYPE;
  q public.confirmation_requests%ROWTYPE;
  t timestamptz;
  agency text;
  why text;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'claim_confirmation_mail: the SHA-256 of a token' USING ERRCODE = 'check_violation';
  END IF;
  t := pg_catalog.clock_timestamp();
  -- MATERIALIZED: once for each org that waits; inlined, it would run again for each of its due mails.
  WITH w AS MATERIALIZED (
    SELECT o.org, (SELECT max(greatest(z.claimed_at, z.finished_at)) FROM public.confirmation_request_mails z
                    WHERE z.org_id = o.org AND z.status <> 'retry') AS last
      FROM (SELECT DISTINCT y.org_id AS org FROM public.confirmation_request_mails y
             WHERE y.status IN ('pending', 'retry') AND y.next_attempt_at <= t) o)
  SELECT x.* INTO m FROM public.confirmation_request_mails x JOIN w ON w.org = x.org_id
   WHERE x.status IN ('pending', 'retry') AND x.next_attempt_at <= t
   ORDER BY w.last NULLS FIRST, x.next_attempt_at, x.request_id LIMIT 1 FOR UPDATE OF x SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  PERFORM public.erasure_pass(m.org_id);
  SELECT x.* INTO q FROM public.confirmation_requests x WHERE x.id = m.request_id FOR UPDATE;
  t := pg_catalog.clock_timestamp();
  agency := public.confirmation_agency_name(m.org_id);
  why := CASE WHEN q.status <> 'open' OR q.expires_at <= t THEN 'request_closed'
              WHEN public.org_locked(m.org_id) THEN 'account_locked'
              WHEN agency IS NULL THEN 'no_agency' END;
  IF why IS NOT NULL THEN
    PERFORM public.confirmation_mail_fail(q.id, why);
    RETURN QUERY SELECT 'ended'::text, q.id, q.org_id, m.attempt, NULL::text, NULL::text, NULL::boolean, NULL::timestamptz;
    RETURN;
  END IF;
  UPDATE public.confirmation_requests x SET token_hash = p_token_hash WHERE x.id = q.id;
  UPDATE public.confirmation_request_mails x
     SET status = 'unknown', reason = 'no_answer_recorded', attempt = m.attempt + 1, claimed_at = t
   WHERE x.request_id = q.id;
  RETURN QUERY SELECT 'claimed'::text, q.id, q.org_id, m.attempt + 1, q.email, agency,
    EXISTS (SELECT 1 FROM public.confirmation_active(q.org_id, coalesce(q.action_id, q.verification_id), 'client')),
    q.expires_at;
END
$$;
