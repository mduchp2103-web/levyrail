-- F2-c2 (docs/debut/f2-chat-approval-spec.md §5, hard rule 5): the queue of chat_deliveries
-- (table of 0077). Interface agreed on #278 (7507815903, C4 7508288095).
-- * claim_chat_deliveries: takes due rows, checks AGAIN that each may still be sent (f2 §6:
--   "refused when it is chosen and again when it is used") and records the attempt BEFORE the
--   call: a claimed row is `unknown` / `no_answer_recorded`. There is no lease: a worker that
--   dies after the claim leaves the row unknown, and nothing sends it again.
-- * finish_chat_delivery: writes what classifyDelivery (packages/notify) concluded, once, on the
--   claimed row of that attempt. Only `retry` makes a row due again, with back-off, 5 attempts
--   at most and never past expires_at.
-- * guard_chat_delivery: what a row is about never changes, a finished row never changes, and
--   a claimed row never goes back to pending.
-- * list_chat_deliveries: what the dashboard shows of an action's prompts ("delivery unknown"),
--   without the destination.
CREATE FUNCTION guard_chat_delivery() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (NEW.id, NEW.org_id, NEW.kind, NEW.channel, NEW.destination, NEW.source_id, NEW.prompt_id,
      NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM
     (OLD.id, OLD.org_id, OLD.kind, OLD.channel, OLD.destination, OLD.source_id, OLD.prompt_id,
      OLD.created_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'chat_deliveries: what a delivery is about never changes' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.finished_at IS NOT NULL THEN
    RAISE EXCEPTION 'chat_deliveries: a finished delivery never changes' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.attempt NOT IN (OLD.attempt, OLD.attempt + 1)
     OR (NEW.attempt = OLD.attempt + 1) IS DISTINCT FROM
        (OLD.status IN ('pending', 'retry') AND NEW.status = 'unknown' AND NEW.finished_at IS NULL) THEN
    RAISE EXCEPTION 'chat_deliveries: an attempt is counted by its claim, and only there' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'unknown' AND NEW.status = 'pending' THEN
    RAISE EXCEPTION 'chat_deliveries: a claimed delivery never becomes pending again' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('pending', 'retry') AND NEW.status NOT IN (OLD.status, 'unknown', 'failed') THEN
    RAISE EXCEPTION 'chat_deliveries: a due delivery is claimed or closed' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.status IN ('sent', 'failed')) AND NEW.finished_at IS NULL THEN
    RAISE EXCEPTION 'chat_deliveries: sent and failed are final' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER chat_deliveries_guard BEFORE UPDATE ON "chat_deliveries"
  FOR EACH ROW EXECUTE FUNCTION guard_chat_delivery();
--> statement-breakpoint
-- The worker's claim, across orgs (like claim_due_deliveries): no org context. A row that may
-- no longer be sent is closed `failed` with a closed reason and is not returned:
--   expired            past its expires_at
--   account_locked     the org is locked (LEV-010)
--   chat_off           a chat channel, and the org's chat delivery is off
--   not_pending        an approval prompt whose action is no longer PENDING
--   destination_gone   the prompt's identity is no longer live at this destination; an alert
--                      whose destination row is gone, disabled or no longer lists the event
-- The ceiling is NOT read here: it is checked when the prompt is made and when it is pressed.
CREATE FUNCTION claim_chat_deliveries(p_limit integer)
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
--> statement-breakpoint
-- What the attempt proved (DeliveryResult and reason of classifyDelivery). Only the claimed
-- row of exactly this attempt is written; anything else is 'stale' and changes nothing.
--   sent     final, with the message reference an edit needs
--   unknown  final: never sent again
--   failed   final
--   retry    due again at now + max(back-off, the provider's retry-after); back-off is 30 s,
--            2 min, 8 min, 32 min; the fifth attempt, or a next time at or past expires_at,
--            closes the row failed / retries_exhausted
CREATE FUNCTION finish_chat_delivery(p_delivery uuid, p_attempt integer, p_result text,
                                     p_reason text, p_message_ref text, p_retry_after_seconds integer)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  t timestamptz := clock_timestamp();
  d public.chat_deliveries%ROWTYPE;
  due timestamptz;
BEGIN
  IF p_delivery IS NULL OR p_attempt IS NULL
     OR p_result IS NULL OR p_result NOT IN ('sent', 'retry', 'unknown', 'failed')
     OR p_reason IS NULL OR p_reason !~ '^[a-z_]{1,40}$'
     OR (p_result = 'sent') IS DISTINCT FROM (p_message_ref IS NOT NULL)
     OR (p_message_ref IS NOT NULL AND p_message_ref !~ '^[!-~]{1,64}$')
     OR (p_retry_after_seconds IS NOT NULL
         AND (p_result <> 'retry' OR p_retry_after_seconds NOT BETWEEN 0 AND 86400)) THEN
    RAISE EXCEPTION 'finish_chat_delivery: malformed result' USING ERRCODE = 'check_violation';
  END IF;
  SELECT x.* INTO d FROM public.chat_deliveries x
   WHERE x.id = p_delivery AND x.attempt = p_attempt AND x.status = 'unknown'
     AND x.failure_reason = 'no_answer_recorded' AND x.finished_at IS NULL
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'stale';
  END IF;
  IF p_result = 'sent' THEN
    UPDATE public.chat_deliveries x
       SET status = 'sent', failure_reason = NULL, provider_message_id = p_message_ref, finished_at = t
     WHERE x.id = d.id;
  ELSIF p_result IN ('unknown', 'failed') THEN
    UPDATE public.chat_deliveries x
       SET status = p_result, failure_reason = p_reason, finished_at = t
     WHERE x.id = d.id;
  ELSE
    due := t + greatest(make_interval(secs => 30 * power(4, d.attempt - 1)),
                        make_interval(secs => coalesce(p_retry_after_seconds, 0)));
    IF d.attempt >= 5 OR due >= d.expires_at THEN
      UPDATE public.chat_deliveries x
         SET status = 'failed', failure_reason = 'retries_exhausted', finished_at = t
       WHERE x.id = d.id;
    ELSE
      UPDATE public.chat_deliveries x
         SET status = 'retry', failure_reason = p_reason, next_attempt_at = due
       WHERE x.id = d.id;
    END IF;
  END IF;
  RETURN 'recorded';
END
$$;
--> statement-breakpoint
-- For the dashboard: the deliveries of the prompts of one action of app.org_id, oldest first,
-- without the destination. A claimed row that was never finished reads `unknown`.
CREATE FUNCTION list_chat_deliveries(p_action uuid)
RETURNS TABLE (channel text, status text, attempt integer, finished_at timestamptz, reason text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT d.channel, d.status, d.attempt, d.finished_at, d.failure_reason
    FROM public.chat_deliveries d
    JOIN public.approval_prompts p ON p.id = d.prompt_id AND p.org_id = d.org_id
   WHERE p.action_id = p_action AND d.org_id = public.app_current_org_id()
   ORDER BY d.created_at, d.id
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION guard_chat_delivery(), claim_chat_deliveries(integer),
  finish_chat_delivery(uuid, integer, text, text, text, integer), list_chat_deliveries(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_chat_deliveries(integer),
  finish_chat_delivery(uuid, integer, text, text, text, integer), list_chat_deliveries(uuid) TO levyrail_app;
