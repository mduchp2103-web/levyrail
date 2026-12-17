-- Account events gain `user_linked` (rule 3, C4's choice (a) on #1523): the operator script
-- link-person.ts creates a person's user in an existing client org outside sign-up, and writes this
-- row in the same transaction, naming the new user. Like a sign-in, it must name its user
-- (auth_events_kind_refs); the same-org trigger of 0030 still holds. No runtime role inserts.
-- ADR-005 §2.8 records the kind (amendment proposed in #1533).
ALTER TABLE "auth_events" DROP CONSTRAINT "auth_events_kind_known";--> statement-breakpoint
ALTER TABLE "auth_events" DROP CONSTRAINT "auth_events_kind_refs";--> statement-breakpoint
ALTER TABLE "auth_events" ADD CONSTRAINT "auth_events_kind_known" CHECK ("auth_events"."kind" IN ('account_created', 'signed_in', 'signed_out', 'api_key_created', 'api_key_revoked', 'account_locked', 'account_unlocked', 'receipt_published', 'receipt_withdrawn', 'client_added', 'session_client_switched', 'user_linked'));--> statement-breakpoint
ALTER TABLE "auth_events" ADD CONSTRAINT "auth_events_kind_refs" CHECK (("auth_events"."kind" NOT IN ('signed_in', 'signed_out', 'client_added', 'session_client_switched', 'user_linked') OR "auth_events"."user_id" IS NOT NULL) AND ("auth_events"."kind" NOT IN ('api_key_created', 'api_key_revoked') OR "auth_events"."api_key_id" IS NOT NULL));
