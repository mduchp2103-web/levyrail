CREATE TYPE "public"."agent_source" AS ENUM('ap2', 'visa_tap', 'mastercard_agent_pay', 'mpp', 'other');--> statement-breakpoint
CREATE TYPE "public"."determination_status" AS ENUM('final', 'needs_review', 'pending_validation');--> statement-breakpoint
CREATE TYPE "public"."evidence_kind" AS ENUM('ip_country', 'declared_country', 'billing_country', 'card_issuer_country', 'bank_country', 'wallet_profile', 'mandate');--> statement-breakpoint
CREATE TYPE "public"."identifier_kind" AS ENUM('wallet', 'agent', 'rail_account');--> statement-breakpoint
CREATE TYPE "public"."jurisdiction_level" AS ENUM('country', 'subdivision', 'county', 'city', 'special');--> statement-breakpoint
CREATE TYPE "public"."observation_source" AS ENUM('middleware', 'psp', 'chain', 'generic');--> statement-breakpoint
CREATE TYPE "public"."org_kind" AS ENUM('platform', 'seller');--> statement-breakpoint
CREATE TYPE "public"."party_kind" AS ENUM('business', 'consumer', 'unknown');--> statement-breakpoint
CREATE TYPE "public"."rail" AS ENUM('x402', 'mpp', 'stripe', 'ap2', 'card', 'lightning', 'generic');--> statement-breakpoint
CREATE TYPE "public"."registration_scheme" AS ENUM('domestic', 'oss_union', 'oss_non_union', 'ioss', 'foreign_simplified', 'other');--> statement-breakpoint
CREATE TYPE "public"."rule_pack_status" AS ENUM('draft', 'active', 'retired');--> statement-breakpoint
CREATE TYPE "public"."tax_regime" AS ENUM('reverse_charge', 'oss', 'domestic', 'out_of_scope', 'zero_rated', 'exempt', 'foreign_registration');--> statement-breakpoint
CREATE TYPE "public"."tax_type" AS ENUM('vat', 'gst', 'consumption_tax', 'sales_tax');--> statement-breakpoint
CREATE TYPE "public"."transaction_kind" AS ENUM('sale', 'refund', 'chargeback');--> statement-breakpoint
CREATE TYPE "public"."validation_status" AS ENUM('unverified', 'valid', 'invalid', 'pending');--> statement-breakpoint
CREATE TABLE "agents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_party_id" uuid NOT NULL,
	"external_ref" text,
	"source" "agent_source" NOT NULL,
	"mandate" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "evidence" (
	"id" uuid PRIMARY KEY NOT NULL,
	"transaction_id" uuid NOT NULL,
	"kind" "evidence_kind" NOT NULL,
	"value" text NOT NULL,
	"source" text NOT NULL,
	"captured_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fx_rates" (
	"id" uuid PRIMARY KEY NOT NULL,
	"source" text NOT NULL,
	"base" text NOT NULL,
	"quote" text NOT NULL,
	"rate_date" date NOT NULL,
	"rate_num" numeric NOT NULL,
	"rate_den" numeric NOT NULL,
	"published_at" timestamp with time zone,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fx_rates_source_base_quote_rate_date_key" UNIQUE("source","base","quote","rate_date"),
	CONSTRAINT "fx_rates_rate_num_integer" CHECK ("fx_rates"."rate_num" = trunc("fx_rates"."rate_num")),
	CONSTRAINT "fx_rates_rate_den_integer" CHECK ("fx_rates"."rate_den" = trunc("fx_rates"."rate_den")),
	CONSTRAINT "fx_rates_rate_den_positive" CHECK ("fx_rates"."rate_den" > 0)
);
--> statement-breakpoint
CREATE TABLE "identifiers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"party_id" uuid NOT NULL,
	"kind" "identifier_kind" NOT NULL,
	"namespace" text NOT NULL,
	"value" text NOT NULL,
	"proof_kind" text DEFAULT 'none' NOT NULL,
	"proof_ref" text,
	"verified_at" timestamp with time zone,
	CONSTRAINT "identifiers_kind_namespace_value_key" UNIQUE("kind","namespace","value")
);
--> statement-breakpoint
CREATE TABLE "jurisdictions" (
	"code" text PRIMARY KEY NOT NULL,
	"parent_code" text,
	"level" "jurisdiction_level" NOT NULL,
	"tax_type" "tax_type" NOT NULL,
	"currency" text NOT NULL,
	"name" text NOT NULL,
	"is_eu" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ledger_entries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"seq" numeric NOT NULL,
	"transaction_id" uuid,
	"entry_kind" text NOT NULL,
	"account" text NOT NULL,
	"amount_num" numeric NOT NULL,
	"amount_den" numeric NOT NULL,
	"currency" text NOT NULL,
	"prev_hash" text NOT NULL,
	"hash" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_entries_org_id_seq_key" UNIQUE("org_id","seq"),
	CONSTRAINT "ledger_entries_seq_integer" CHECK ("ledger_entries"."seq" = trunc("ledger_entries"."seq")),
	CONSTRAINT "ledger_entries_seq_positive" CHECK ("ledger_entries"."seq" >= 1),
	CONSTRAINT "ledger_entries_amount_num_integer" CHECK ("ledger_entries"."amount_num" = trunc("ledger_entries"."amount_num")),
	CONSTRAINT "ledger_entries_amount_den_integer" CHECK ("ledger_entries"."amount_den" = trunc("ledger_entries"."amount_den")),
	CONSTRAINT "ledger_entries_amount_den_positive" CHECK ("ledger_entries"."amount_den" > 0),
	CONSTRAINT "ledger_entries_prev_hash_sha256" CHECK ("ledger_entries"."prev_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "ledger_entries_hash_sha256" CHECK ("ledger_entries"."hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "observations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"transaction_id" uuid NOT NULL,
	"raw_event_id" uuid NOT NULL,
	"source" "observation_source" NOT NULL,
	"correlation_keys" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "observations_raw_event_id_unique" UNIQUE("raw_event_id")
);
--> statement-breakpoint
CREATE TABLE "organizations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" "org_kind" NOT NULL,
	"parent_org_id" uuid,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "parties" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"kind" "party_kind" NOT NULL,
	"country_code" text,
	"display_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "party_tax_ids" (
	"id" uuid PRIMARY KEY NOT NULL,
	"party_id" uuid NOT NULL,
	"jurisdiction_code" text NOT NULL,
	"tax_id" text NOT NULL,
	"validation_status" "validation_status" DEFAULT 'unverified' NOT NULL,
	"validation_source" text,
	"consultation_ref" text,
	"validated_at" timestamp with time zone,
	"valid_from" timestamp with time zone,
	"valid_to" timestamp with time zone,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "raw_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"rail" "rail" NOT NULL,
	"source_ref" text NOT NULL,
	"payload" jsonb NOT NULL,
	"payload_hash" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "raw_events_rail_source_ref_payload_hash_key" UNIQUE("rail","source_ref","payload_hash"),
	CONSTRAINT "raw_events_payload_hash_sha256" CHECK ("raw_events"."payload_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "rule_packs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"jurisdiction_code" text NOT NULL,
	"version" text NOT NULL,
	"status" "rule_pack_status" DEFAULT 'draft' NOT NULL,
	"valid_from" timestamp with time zone NOT NULL,
	"valid_to" timestamp with time zone,
	"content" jsonb NOT NULL,
	"content_hash" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rule_packs_jurisdiction_code_version_key" UNIQUE("jurisdiction_code","version"),
	CONSTRAINT "rule_packs_content_hash_sha256" CHECK ("rule_packs"."content_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "rule_packs_valid_range" CHECK ("rule_packs"."valid_to" IS NULL OR "rule_packs"."valid_to" > "rule_packs"."valid_from")
);
--> statement-breakpoint
CREATE TABLE "tax_determinations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"transaction_id" uuid NOT NULL,
	"rule_pack_id" uuid,
	"jurisdiction_code" text NOT NULL,
	"regime" "tax_regime" NOT NULL,
	"rate_num" numeric NOT NULL,
	"rate_den" numeric NOT NULL,
	"tax_num" numeric NOT NULL,
	"tax_den" numeric NOT NULL,
	"currency" text NOT NULL,
	"explanation" text NOT NULL,
	"status" "determination_status" NOT NULL,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tax_determinations_rate_num_integer" CHECK ("tax_determinations"."rate_num" = trunc("tax_determinations"."rate_num")),
	CONSTRAINT "tax_determinations_rate_den_integer" CHECK ("tax_determinations"."rate_den" = trunc("tax_determinations"."rate_den")),
	CONSTRAINT "tax_determinations_rate_den_positive" CHECK ("tax_determinations"."rate_den" > 0),
	CONSTRAINT "tax_determinations_tax_num_integer" CHECK ("tax_determinations"."tax_num" = trunc("tax_determinations"."tax_num")),
	CONSTRAINT "tax_determinations_tax_den_integer" CHECK ("tax_determinations"."tax_den" = trunc("tax_determinations"."tax_den")),
	CONSTRAINT "tax_determinations_tax_den_positive" CHECK ("tax_determinations"."tax_den" > 0)
);
--> statement-breakpoint
CREATE TABLE "tax_registrations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"jurisdiction_code" text NOT NULL,
	"tax_id" text NOT NULL,
	"scheme" "registration_scheme" NOT NULL,
	"valid_from" timestamp with time zone NOT NULL,
	"valid_to" timestamp with time zone,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tax_registrations_valid_range" CHECK ("tax_registrations"."valid_to" IS NULL OR "tax_registrations"."valid_to" > "tax_registrations"."valid_from")
);
--> statement-breakpoint
CREATE TABLE "transactions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"rail" "rail" NOT NULL,
	"external_ref" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"amount_minor" numeric NOT NULL,
	"asset_code" text NOT NULL,
	"asset_decimals" integer NOT NULL,
	"kind" "transaction_kind" NOT NULL,
	"supply_type" text,
	"buyer_party_id" uuid,
	"agent_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "transactions_org_id_rail_external_ref_key" UNIQUE("org_id","rail","external_ref"),
	CONSTRAINT "transactions_amount_minor_integer" CHECK ("transactions"."amount_minor" = trunc("transactions"."amount_minor")),
	CONSTRAINT "transactions_asset_decimals_range" CHECK ("transactions"."asset_decimals" BETWEEN 0 AND 36)
);
--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_owner_party_id_parties_id_fk" FOREIGN KEY ("owner_party_id") REFERENCES "public"."parties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence" ADD CONSTRAINT "evidence_transaction_id_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identifiers" ADD CONSTRAINT "identifiers_party_id_parties_id_fk" FOREIGN KEY ("party_id") REFERENCES "public"."parties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jurisdictions" ADD CONSTRAINT "jurisdictions_parent_code_jurisdictions_code_fk" FOREIGN KEY ("parent_code") REFERENCES "public"."jurisdictions"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_transaction_id_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "observations" ADD CONSTRAINT "observations_transaction_id_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "observations" ADD CONSTRAINT "observations_raw_event_id_raw_events_id_fk" FOREIGN KEY ("raw_event_id") REFERENCES "public"."raw_events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_parent_org_id_organizations_id_fk" FOREIGN KEY ("parent_org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "parties" ADD CONSTRAINT "parties_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "party_tax_ids" ADD CONSTRAINT "party_tax_ids_party_id_parties_id_fk" FOREIGN KEY ("party_id") REFERENCES "public"."parties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "raw_events" ADD CONSTRAINT "raw_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rule_packs" ADD CONSTRAINT "rule_packs_jurisdiction_code_jurisdictions_code_fk" FOREIGN KEY ("jurisdiction_code") REFERENCES "public"."jurisdictions"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD CONSTRAINT "tax_determinations_transaction_id_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD CONSTRAINT "tax_determinations_rule_pack_id_rule_packs_id_fk" FOREIGN KEY ("rule_pack_id") REFERENCES "public"."rule_packs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_determinations" ADD CONSTRAINT "tax_determinations_jurisdiction_code_jurisdictions_code_fk" FOREIGN KEY ("jurisdiction_code") REFERENCES "public"."jurisdictions"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_registrations" ADD CONSTRAINT "tax_registrations_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_registrations" ADD CONSTRAINT "tax_registrations_jurisdiction_code_jurisdictions_code_fk" FOREIGN KEY ("jurisdiction_code") REFERENCES "public"."jurisdictions"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_buyer_party_id_parties_id_fk" FOREIGN KEY ("buyer_party_id") REFERENCES "public"."parties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agents_owner_party_idx" ON "agents" USING btree ("owner_party_id");--> statement-breakpoint
CREATE INDEX "evidence_transaction_idx" ON "evidence" USING btree ("transaction_id");--> statement-breakpoint
CREATE INDEX "identifiers_party_idx" ON "identifiers" USING btree ("party_id");--> statement-breakpoint
CREATE INDEX "observations_transaction_idx" ON "observations" USING btree ("transaction_id");--> statement-breakpoint
CREATE INDEX "parties_org_idx" ON "parties" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "party_tax_ids_party_idx" ON "party_tax_ids" USING btree ("party_id");--> statement-breakpoint
CREATE INDEX "raw_events_org_idx" ON "raw_events" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "tax_determinations_transaction_idx" ON "tax_determinations" USING btree ("transaction_id","computed_at");--> statement-breakpoint
CREATE INDEX "tax_registrations_org_idx" ON "tax_registrations" USING btree ("org_id");