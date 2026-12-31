-- ADR-010 §2.8 point 2: six tables that an erasure empties, or that lead to such a row, get the write
-- guard. Each takes no new row of an erased org (LRE01), as its other content. The write waits for a
-- running erasure at its first statement on these tables, before it holds a row the erasure needs.
-- * notification_settings stands for the destinations: every save writes it first.
-- * A sign-in flow has no org, so only a connect flow is guarded.
-- * slack_complete_install holds its flow before it passes the gate: it and an erasure in the same
--   instant can end each other with a deadlock error. Nothing is stored then, and the erasure can be
--   run again.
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
