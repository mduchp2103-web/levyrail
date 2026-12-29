-- F16-4 (ADR-010 §2.8 point 2): six tables an erasure empties, or that lead to such a row, had no write guard.
-- A request that was past its sign-in when the account was locked could still store, after the erasure, an
-- address to verify, a link code, notification destinations, the report branding a Slack installation with
-- its token, or a started connection, which then takes a sealed secret; a second erasure answers with the stored counts and removes nothing. Each takes no new row now
-- (LRE01), as the other content of an erased org. The write waits for a running erasure at its first
-- statement on these tables, before it holds a row the erasure needs. notification_settings stands for the
-- destinations: every save writes it first. A sign-in flow has no org, so only a connect flow is guarded.
-- (slack_complete_install holds its flow before it passes the gate: it and an erasure in the same instant can
-- end each other, one of them with a deadlock error; nothing is stored then, and the erasure can be run again.)
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "chat_link_codes"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "email_checks"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "notification_settings"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "report_branding"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "slack_installations"
  FOR EACH ROW EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
CREATE TRIGGER zz_erasure_guard BEFORE INSERT ON "oauth_flows"
  FOR EACH ROW WHEN (NEW.org_id IS NOT NULL) EXECUTE FUNCTION erasure_guard('refuse');
--> statement-breakpoint
-- The confirmation of a chat queues a mail to the person's own address (0102): it passes the gate first too, so
-- the mail is not queued behind the erasure. Nothing else of it changes; grants stay (REPLACE).
CREATE OR REPLACE FUNCTION confirm_chat_identity(p_user uuid, p_identity uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  org uuid := public.app_current_org_id();
  t timestamptz := clock_timestamp();
BEGIN
  IF org IS NULL THEN RETURN 'not_found'; END IF;
  -- 0206: the erasure gate before the identity's row, and nothing for an erased org.
  IF public.erasure_pass(org) IS NOT NULL THEN RETURN 'not_found'; END IF;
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
