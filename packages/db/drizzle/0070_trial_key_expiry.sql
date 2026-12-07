ALTER TABLE "api_keys" ADD COLUMN "expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "auth_events" ADD COLUMN "key_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_expiry_after_creation" CHECK ("api_keys"."expires_at" IS NULL OR "api_keys"."expires_at" > "api_keys"."created_at");--> statement-breakpoint
ALTER TABLE "auth_events" ADD CONSTRAINT "auth_events_key_expiry_on_create" CHECK ("auth_events"."key_expires_at" IS NULL OR "auth_events"."kind" = 'api_key_created');