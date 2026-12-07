CREATE TABLE "oauth_flows" (
	"id" uuid PRIMARY KEY NOT NULL,
	"purpose" text NOT NULL,
	"provider" text NOT NULL,
	"state_hash" text NOT NULL,
	"ip_hmac" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"org_id" uuid,
	"user_id" uuid,
	"session_id" uuid,
	"host" text,
	CONSTRAINT "oauth_flows_state_hash_unique" UNIQUE("state_hash"),
	CONSTRAINT "oauth_flows_state_hash_sha256" CHECK ("oauth_flows"."state_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "oauth_flows_ip_hmac_sha256" CHECK ("oauth_flows"."ip_hmac" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "oauth_flows_purpose" CHECK (("oauth_flows"."purpose" = 'login' AND "oauth_flows"."provider" IN ('google', 'github') AND "oauth_flows"."org_id" IS NULL AND "oauth_flows"."user_id" IS NULL AND "oauth_flows"."session_id" IS NULL AND "oauth_flows"."host" IS NULL) OR ("oauth_flows"."purpose" = 'connect' AND "oauth_flows"."provider" IN ('notion', 'shopify') AND "oauth_flows"."org_id" IS NOT NULL AND "oauth_flows"."user_id" IS NOT NULL AND "oauth_flows"."session_id" IS NOT NULL AND CASE "oauth_flows"."provider" WHEN 'shopify' THEN "oauth_flows"."host" IS NOT NULL AND "oauth_flows"."host" ~ '^[a-z0-9][a-z0-9-]{0,59}\.myshopify\.com$' ELSE "oauth_flows"."host" IS NULL END)),
	CONSTRAINT "oauth_flows_times" CHECK ("oauth_flows"."expires_at" > "oauth_flows"."created_at" AND "oauth_flows"."expires_at" <= "oauth_flows"."created_at" + interval '10 minutes' AND ("oauth_flows"."consumed_at" IS NULL OR "oauth_flows"."consumed_at" >= "oauth_flows"."created_at"))
);
--> statement-breakpoint
CREATE TABLE "user_identities" (
	"id" uuid PRIMARY KEY NOT NULL,
	"person_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"subject" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"last_used_at" timestamp with time zone NOT NULL,
	CONSTRAINT "user_identities_provider_subject_key" UNIQUE("provider","subject"),
	CONSTRAINT "user_identities_person_provider_key" UNIQUE("person_id","provider"),
	CONSTRAINT "user_identities_shape" CHECK ("user_identities"."provider" IN ('google', 'github') AND "user_identities"."subject" ~ '^[!-~]{1,255}$' AND "user_identities"."last_used_at" >= "user_identities"."created_at")
);
--> statement-breakpoint
ALTER TABLE "magic_link_tokens" ADD COLUMN "identity_provider" text;--> statement-breakpoint
ALTER TABLE "magic_link_tokens" ADD COLUMN "identity_subject" text;--> statement-breakpoint
ALTER TABLE "magic_link_tokens" ADD COLUMN "binding_hash" text;--> statement-breakpoint
ALTER TABLE "oauth_flows" ADD CONSTRAINT "oauth_flows_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_flows" ADD CONSTRAINT "oauth_flows_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_flows" ADD CONSTRAINT "oauth_flows_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_identities" ADD CONSTRAINT "user_identities_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "oauth_flows_org_idx" ON "oauth_flows" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "oauth_flows_expires_idx" ON "oauth_flows" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "magic_link_tokens" ADD CONSTRAINT "magic_link_tokens_identity" CHECK (("magic_link_tokens"."identity_provider" IS NULL AND "magic_link_tokens"."identity_subject" IS NULL AND "magic_link_tokens"."binding_hash" IS NULL) OR ("magic_link_tokens"."identity_provider" IN ('google', 'github') AND "magic_link_tokens"."identity_subject" ~ '^[!-~]{1,255}$' AND "magic_link_tokens"."binding_hash" ~ '^[0-9a-f]{64}$' AND "magic_link_tokens"."expires_at" <= "magic_link_tokens"."created_at" + interval '60 seconds'));