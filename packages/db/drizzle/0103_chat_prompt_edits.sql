CREATE TABLE "chat_prompt_edits" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"delivery_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"status" text NOT NULL,
	"attempt" integer NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"failure_reason" text,
	CONSTRAINT "chat_prompt_edits_delivery_id_key" UNIQUE("delivery_id"),
	CONSTRAINT "chat_prompt_edits_status_known" CHECK ("chat_prompt_edits"."status" IN ('pending', 'done', 'failed')),
	CONSTRAINT "chat_prompt_edits_shape" CHECK ("chat_prompt_edits"."attempt" BETWEEN 0 AND 5 AND (("chat_prompt_edits"."status" = 'pending') = ("chat_prompt_edits"."finished_at" IS NULL)) AND (("chat_prompt_edits"."status" = 'failed') = ("chat_prompt_edits"."failure_reason" IS NOT NULL)) AND ("chat_prompt_edits"."failure_reason" IS NULL OR "chat_prompt_edits"."failure_reason" ~ '^[a-z_]{1,40}$'))
);
--> statement-breakpoint
ALTER TABLE "chat_prompt_edits" ADD CONSTRAINT "chat_prompt_edits_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_prompt_edits" ADD CONSTRAINT "chat_prompt_edits_delivery_id_chat_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."chat_deliveries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_prompt_edits" ADD CONSTRAINT "chat_prompt_edits_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chat_prompt_edits_due_idx" ON "chat_prompt_edits" USING btree ("next_attempt_at") WHERE "chat_prompt_edits"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "chat_prompt_edits_org_idx" ON "chat_prompt_edits" USING btree ("org_id","created_at");
--> statement-breakpoint
-- Hand-written from here. F2-c3 (docs/debut/f2-chat-approval-spec.md §4; interface on #278
-- 7581052496, C2 7581188837): a sent approval prompt is edited once its action is no longer
-- pending, so the chat does not keep offering buttons for a decision that is made.
-- * chat_prompt_edits: one row per SENT delivery of a prompt. No grant to any runtime role and
--   no policy: only the functions below read or write it. It goes with its delivery (ON DELETE
--   CASCADE); the erasure of an account deletes the org's deliveries (0077).
-- * queue_prompt_edits: AFTER UPDATE on actions, when authorization_status leaves PENDING (a
--   decision in the dashboard or in chat, an expiry, a cancel, an invalidation): one pending
--   edit per sent delivery of the action's prompts, in the same transaction.
-- * finish_chat_delivery (body of 0078, the insert is marked 0103): a message that turns out
--   sent after its action left PENDING gets its edit there.
-- * claim_chat_prompt_edits / finish_chat_prompt_edit: the worker's queue, across orgs. Hard
--   rule 5 and why this claim is a lease of two minutes and not a single shot: the edit replaces
--   the message with the action's status as it is NOW, without buttons. Sending it twice leaves
--   the same message, so an edit whose answer was lost is safe to repeat; the attempt is still
--   counted by the claim, five at most, and nothing is tried later than 24 hours after the row
--   was made.
REVOKE ALL ON chat_prompt_edits FROM PUBLIC;
--> statement-breakpoint
ALTER TABLE "chat_prompt_edits" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TRIGGER chat_prompt_edits_same_org BEFORE INSERT ON "chat_prompt_edits"
  FOR EACH ROW EXECUTE FUNCTION check_refs_same_org('delivery_id:chat_deliveries', 'action_id:actions');
--> statement-breakpoint
CREATE FUNCTION guard_chat_prompt_edit() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF (NEW.id, NEW.org_id, NEW.delivery_id, NEW.action_id, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.org_id, OLD.delivery_id, OLD.action_id, OLD.created_at) THEN
    RAISE EXCEPTION 'chat_prompt_edits: what an edit is about never changes' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.finished_at IS NOT NULL THEN
    RAISE EXCEPTION 'chat_prompt_edits: a finished edit never changes' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.attempt NOT IN (OLD.attempt, OLD.attempt + 1) THEN
    RAISE EXCEPTION 'chat_prompt_edits: an attempt is counted one at a time' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER chat_prompt_edits_guard BEFORE UPDATE ON "chat_prompt_edits"
  FOR EACH ROW EXECUTE FUNCTION guard_chat_prompt_edit();
--> statement-breakpoint
-- The deliveries of the action's prompts are locked first: a finish_chat_delivery that is
-- writing `sent` at this moment is waited for, and its row is then read as it committed.
CREATE FUNCTION queue_prompt_edits() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  t timestamptz := clock_timestamp();
BEGIN
  PERFORM 1 FROM public.chat_deliveries d
    JOIN public.approval_prompts p ON p.id = d.prompt_id AND p.org_id = d.org_id
   WHERE p.action_id = NEW.id AND p.org_id = NEW.org_id AND d.kind = 'approval_pending'
   ORDER BY d.id
   FOR UPDATE OF d;
  INSERT INTO public.chat_prompt_edits
      (id, org_id, delivery_id, action_id, status, attempt, next_attempt_at, created_at)
    SELECT gen_random_uuid(), NEW.org_id, d.id, NEW.id, 'pending', 0, t, t
      FROM public.chat_deliveries d
      JOIN public.approval_prompts p ON p.id = d.prompt_id AND p.org_id = d.org_id
     WHERE p.action_id = NEW.id AND p.org_id = NEW.org_id AND d.kind = 'approval_pending'
       AND d.status = 'sent' AND d.provider_message_id IS NOT NULL
    ON CONFLICT (delivery_id) DO NOTHING;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER actions_queue_prompt_edits AFTER UPDATE OF authorization_status ON "actions"
  FOR EACH ROW WHEN (OLD.authorization_status = 'PENDING' AND NEW.authorization_status <> 'PENDING')
  EXECUTE FUNCTION queue_prompt_edits();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION finish_chat_delivery(p_delivery uuid, p_attempt integer, p_result text,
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
    -- 0103: the decision came while the message was on its way. The row lock above and the
    -- lock queue_prompt_edits takes on the same row put the two in one order: whichever is
    -- second sees the other's result.
    IF d.kind = 'approval_pending' THEN
      INSERT INTO public.chat_prompt_edits
          (id, org_id, delivery_id, action_id, status, attempt, next_attempt_at, created_at)
        SELECT gen_random_uuid(), d.org_id, d.id, p.action_id, 'pending', 0, t, t
          FROM public.approval_prompts p
          JOIN public.actions a ON a.id = p.action_id AND a.org_id = d.org_id
         WHERE p.id = d.prompt_id AND p.org_id = d.org_id AND a.authorization_status <> 'PENDING'
        ON CONFLICT (delivery_id) DO NOTHING;
    END IF;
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
-- The worker's claim, across orgs: no org context. A due edit that may no longer be made is
-- closed `failed` with a closed reason and is not returned:
--   expired            made more than 24 hours ago
--   retries_exhausted  five attempts are used
--   account_locked     the org is locked (LEV-010)
--   chat_off           the org's chat delivery is off: nothing is sent to a chat, an edit included
--   destination_gone   the prompt's identity is no longer live at this destination
-- A returned edit is leased for two minutes: unfinished, it is due again after that.
CREATE FUNCTION claim_chat_prompt_edits(p_limit integer)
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
     WHERE x.status = 'pending' AND x.next_attempt_at <= t
     ORDER BY x.next_attempt_at, x.id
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
-- What the attempt concluded, on the pending row of exactly this attempt; anything else is
-- 'stale' and changes nothing.
--   done    final
--   failed  final, with the reason
--   retry   due again at now + max(back-off, the provider's retry-after); back-off as
--           chat_deliveries (30 s, 2 min, 8 min, 32 min); after the fifth attempt, or a next
--           time at or past 24 hours after the row was made, the row is failed / retries_exhausted
CREATE FUNCTION finish_chat_prompt_edit(p_edit uuid, p_attempt integer, p_result text,
                                        p_reason text, p_retry_after_seconds integer)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  t timestamptz := clock_timestamp();
  e public.chat_prompt_edits%ROWTYPE;
  due timestamptz;
BEGIN
  IF p_edit IS NULL OR p_attempt IS NULL
     OR p_result IS NULL OR p_result NOT IN ('done', 'retry', 'failed')
     OR p_reason IS NULL OR p_reason !~ '^[a-z_]{1,40}$'
     OR (p_retry_after_seconds IS NOT NULL
         AND (p_result <> 'retry' OR p_retry_after_seconds NOT BETWEEN 0 AND 86400)) THEN
    RAISE EXCEPTION 'finish_chat_prompt_edit: malformed result' USING ERRCODE = 'check_violation';
  END IF;
  SELECT x.* INTO e FROM public.chat_prompt_edits x
   WHERE x.id = p_edit AND x.attempt = p_attempt AND x.status = 'pending'
   FOR UPDATE;
  IF NOT FOUND OR e.attempt = 0 THEN
    RETURN 'stale';
  END IF;
  IF p_result = 'done' THEN
    UPDATE public.chat_prompt_edits x SET status = 'done', finished_at = t WHERE x.id = e.id;
  ELSIF p_result = 'failed' THEN
    UPDATE public.chat_prompt_edits x
       SET status = 'failed', failure_reason = p_reason, finished_at = t
     WHERE x.id = e.id;
  ELSE
    due := t + greatest(make_interval(secs => 30 * power(4, e.attempt - 1)),
                        make_interval(secs => coalesce(p_retry_after_seconds, 0)));
    IF e.attempt >= 5 OR due >= e.created_at + interval '24 hours' THEN
      UPDATE public.chat_prompt_edits x
         SET status = 'failed', failure_reason = 'retries_exhausted', finished_at = t
       WHERE x.id = e.id;
    ELSE
      UPDATE public.chat_prompt_edits x SET next_attempt_at = due WHERE x.id = e.id;
    END IF;
  END IF;
  RETURN 'recorded';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION guard_chat_prompt_edit(), queue_prompt_edits(),
  claim_chat_prompt_edits(integer), finish_chat_prompt_edit(uuid, integer, text, text, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_chat_prompt_edits(integer),
  finish_chat_prompt_edit(uuid, integer, text, text, integer) TO levyrail_app;
