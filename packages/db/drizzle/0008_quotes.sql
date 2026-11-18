CREATE TABLE "facts_snapshots" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"hash" text NOT NULL,
	"content" jsonb NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "facts_snapshots_org_id_hash_key" UNIQUE("org_id","hash"),
	CONSTRAINT "facts_snapshots_hash_sha256" CHECK ("facts_snapshots"."hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "quote_bindings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"quote_id" text NOT NULL,
	"option_index" integer NOT NULL,
	"transaction_id" uuid NOT NULL,
	"result" text NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quote_bindings_result_known" CHECK ("quote_bindings"."result" IN ('bound', 'expired', 'amount_mismatch', 'asset_mismatch', 'pay_to_mismatch', 'already_bound', 'snapshot_mismatch'))
);
--> statement-breakpoint
CREATE TABLE "quote_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"quote_id" text NOT NULL,
	"seq" integer DEFAULT 0 NOT NULL,
	"state" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"reason" text,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quote_events_quote_id_seq_key" UNIQUE("quote_id","seq"),
	CONSTRAINT "quote_events_state_known" CHECK ("quote_events"."state" IN ('created', 'validated', 'issued', 'bound', 'consumed', 'expired', 'voided'))
);
--> statement-breakpoint
CREATE TABLE "tax_quote_options" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"quote_id" text NOT NULL,
	"option_index" integer NOT NULL,
	"scheme" text NOT NULL,
	"network" text NOT NULL,
	"asset_id" text NOT NULL,
	"asset_decimals" integer NOT NULL,
	"pay_to" text NOT NULL,
	"amount_atomic" numeric NOT NULL,
	"net_num" numeric NOT NULL,
	"net_den" numeric NOT NULL,
	"tax_num" numeric NOT NULL,
	"tax_den" numeric NOT NULL,
	"taxable_base_num" numeric NOT NULL,
	"taxable_base_den" numeric NOT NULL,
	"tax_amount_num" numeric NOT NULL,
	"tax_amount_den" numeric NOT NULL,
	"fx" jsonb,
	"valuation" jsonb,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tax_quote_options_quote_id_option_index_key" UNIQUE("quote_id","option_index"),
	CONSTRAINT "tax_quote_options_option_index_nonnegative" CHECK ("tax_quote_options"."option_index" >= 0),
	CONSTRAINT "tax_quote_options_network_caip2" CHECK ("tax_quote_options"."network" ~ '^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$'),
	CONSTRAINT "tax_quote_options_asset_id_caip19" CHECK ("tax_quote_options"."asset_id" ~ '^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}/[-a-z0-9]{3,8}:[-.%a-zA-Z0-9]{1,128}$'),
	CONSTRAINT "tax_quote_options_asset_decimals_range" CHECK ("tax_quote_options"."asset_decimals" BETWEEN 0 AND 36),
	CONSTRAINT "tax_quote_options_amount_atomic_integer" CHECK ("tax_quote_options"."amount_atomic" = trunc("tax_quote_options"."amount_atomic")),
	CONSTRAINT "tax_quote_options_amount_atomic_positive" CHECK ("tax_quote_options"."amount_atomic" > 0),
	CONSTRAINT "tax_quote_options_net_num_integer" CHECK ("tax_quote_options"."net_num" = trunc("tax_quote_options"."net_num")),
	CONSTRAINT "tax_quote_options_net_den_integer" CHECK ("tax_quote_options"."net_den" = trunc("tax_quote_options"."net_den")),
	CONSTRAINT "tax_quote_options_net_den_positive" CHECK ("tax_quote_options"."net_den" > 0),
	CONSTRAINT "tax_quote_options_tax_num_integer" CHECK ("tax_quote_options"."tax_num" = trunc("tax_quote_options"."tax_num")),
	CONSTRAINT "tax_quote_options_tax_den_integer" CHECK ("tax_quote_options"."tax_den" = trunc("tax_quote_options"."tax_den")),
	CONSTRAINT "tax_quote_options_tax_den_positive" CHECK ("tax_quote_options"."tax_den" > 0),
	CONSTRAINT "tax_quote_options_taxable_base_num_integer" CHECK ("tax_quote_options"."taxable_base_num" = trunc("tax_quote_options"."taxable_base_num")),
	CONSTRAINT "tax_quote_options_taxable_base_den_integer" CHECK ("tax_quote_options"."taxable_base_den" = trunc("tax_quote_options"."taxable_base_den")),
	CONSTRAINT "tax_quote_options_taxable_base_den_positive" CHECK ("tax_quote_options"."taxable_base_den" > 0),
	CONSTRAINT "tax_quote_options_tax_amount_num_integer" CHECK ("tax_quote_options"."tax_amount_num" = trunc("tax_quote_options"."tax_amount_num")),
	CONSTRAINT "tax_quote_options_tax_amount_den_integer" CHECK ("tax_quote_options"."tax_amount_den" = trunc("tax_quote_options"."tax_amount_den")),
	CONSTRAINT "tax_quote_options_tax_amount_den_positive" CHECK ("tax_quote_options"."tax_amount_den" > 0),
	CONSTRAINT "tax_quote_options_amount_is_net_plus_tax" CHECK ("tax_quote_options"."amount_atomic" * "tax_quote_options"."net_den" * "tax_quote_options"."tax_den" = ("tax_quote_options"."net_num" * "tax_quote_options"."tax_den" + "tax_quote_options"."tax_num" * "tax_quote_options"."net_den") * power(10::numeric, "tax_quote_options"."asset_decimals"))
);
--> statement-breakpoint
CREATE TABLE "tax_quotes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"quote_id" text NOT NULL,
	"org_id" uuid NOT NULL,
	"facts_snapshot_hash" text NOT NULL,
	"use_policy" text NOT NULL,
	"max_uses" integer,
	"issued_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"resource" text NOT NULL,
	"jurisdiction" text NOT NULL,
	"tax_type" text NOT NULL,
	"mechanism" text NOT NULL,
	"vat_category" text NOT NULL,
	"exemption_reason_code" text,
	"liability_role" text NOT NULL,
	"buyer_status_basis" text NOT NULL,
	"tax_profile_ref" text,
	"seller_tax_id" text,
	"invoice_policy" text NOT NULL,
	"rate_num" numeric NOT NULL,
	"rate_den" numeric NOT NULL,
	"tax_currency" text NOT NULL,
	"rounding_policy_id" text NOT NULL,
	"rule_packs" jsonb NOT NULL,
	"review_reasons" text[] NOT NULL,
	"quote_determination_id" uuid,
	"jws" text NOT NULL,
	"kid" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tax_quotes_quote_id_unique" UNIQUE("quote_id"),
	CONSTRAINT "tax_quotes_org_id_quote_id_key" UNIQUE("org_id","quote_id"),
	CONSTRAINT "tax_quotes_quote_id_format" CHECK ("tax_quotes"."quote_id" ~ '^qt_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
	CONSTRAINT "tax_quotes_facts_snapshot_hash_sha256" CHECK ("tax_quotes"."facts_snapshot_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "tax_quotes_tax_profile_ref_sha256" CHECK ("tax_quotes"."tax_profile_ref" IS NULL OR "tax_quotes"."tax_profile_ref" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "tax_quotes_use_policy_known" CHECK ("tax_quotes"."use_policy" IN ('single_use', 'multi_use')),
	CONSTRAINT "tax_quotes_max_uses" CHECK (("tax_quotes"."use_policy" = 'single_use' AND "tax_quotes"."max_uses" IS NULL) OR ("tax_quotes"."use_policy" = 'multi_use' AND "tax_quotes"."max_uses" >= 2)),
	CONSTRAINT "tax_quotes_expires_after_issue" CHECK ("tax_quotes"."expires_at" > "tax_quotes"."issued_at"),
	CONSTRAINT "tax_quotes_rate_num_integer" CHECK ("tax_quotes"."rate_num" = trunc("tax_quotes"."rate_num")),
	CONSTRAINT "tax_quotes_rate_den_integer" CHECK ("tax_quotes"."rate_den" = trunc("tax_quotes"."rate_den")),
	CONSTRAINT "tax_quotes_rate_den_positive" CHECK ("tax_quotes"."rate_den" > 0),
	CONSTRAINT "tax_quotes_tax_currency_iso4217" CHECK ("tax_quotes"."tax_currency" ~ '^[A-Z]{3}$')
);
--> statement-breakpoint
ALTER TABLE "facts_snapshots" ADD CONSTRAINT "facts_snapshots_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quote_bindings" ADD CONSTRAINT "quote_bindings_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quote_bindings" ADD CONSTRAINT "quote_bindings_quote_id_tax_quotes_quote_id_fk" FOREIGN KEY ("quote_id") REFERENCES "public"."tax_quotes"("quote_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quote_bindings" ADD CONSTRAINT "quote_bindings_transaction_id_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quote_events" ADD CONSTRAINT "quote_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quote_events" ADD CONSTRAINT "quote_events_quote_id_tax_quotes_quote_id_fk" FOREIGN KEY ("quote_id") REFERENCES "public"."tax_quotes"("quote_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_quote_options" ADD CONSTRAINT "tax_quote_options_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_quote_options" ADD CONSTRAINT "tax_quote_options_quote_id_tax_quotes_quote_id_fk" FOREIGN KEY ("quote_id") REFERENCES "public"."tax_quotes"("quote_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tax_quotes" ADD CONSTRAINT "tax_quotes_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "quote_bindings_quote_idx" ON "quote_bindings" USING btree ("quote_id");

--> statement-breakpoint
-- Brief 11 PR D1. Quotes are append-only and tenant-isolated; the lifecycle is a log of states.
GRANT SELECT, INSERT ON facts_snapshots, tax_quotes, tax_quote_options, quote_events, quote_bindings TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "facts_snapshots" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY facts_snapshots_tenant ON "facts_snapshots" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER facts_snapshots_append_only BEFORE UPDATE OR DELETE ON "facts_snapshots"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER facts_snapshots_append_only_truncate BEFORE TRUNCATE ON "facts_snapshots"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
ALTER TABLE "tax_quotes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tax_quotes_tenant ON "tax_quotes" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER tax_quotes_append_only BEFORE UPDATE OR DELETE ON "tax_quotes"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER tax_quotes_append_only_truncate BEFORE TRUNCATE ON "tax_quotes"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
ALTER TABLE "tax_quote_options" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tax_quote_options_tenant ON "tax_quote_options" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER tax_quote_options_append_only BEFORE UPDATE OR DELETE ON "tax_quote_options"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER tax_quote_options_append_only_truncate BEFORE TRUNCATE ON "tax_quote_options"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
ALTER TABLE "quote_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY quote_events_tenant ON "quote_events" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER quote_events_append_only BEFORE UPDATE OR DELETE ON "quote_events"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER quote_events_append_only_truncate BEFORE TRUNCATE ON "quote_events"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
ALTER TABLE "quote_bindings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY quote_bindings_tenant ON "quote_bindings" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER quote_bindings_append_only BEFORE UPDATE OR DELETE ON "quote_bindings"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER quote_bindings_append_only_truncate BEFORE TRUNCATE ON "quote_bindings"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- A quote must point at a facts snapshot of its own org.
CREATE OR REPLACE FUNCTION check_tax_quote() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM facts_snapshots f WHERE f.org_id = NEW.org_id AND f.hash = NEW.facts_snapshot_hash) THEN
    RAISE EXCEPTION 'tax_quotes: facts snapshot % is not stored for this organization', NEW.facts_snapshot_hash
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER tax_quotes_check BEFORE INSERT ON "tax_quotes"
  FOR EACH ROW EXECUTE FUNCTION check_tax_quote();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION check_quote_child_same_org() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF (SELECT org_id FROM tax_quotes WHERE quote_id = NEW.quote_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM reject_cross_org('quote_id');
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER tax_quote_options_same_org BEFORE INSERT ON "tax_quote_options"
  FOR EACH ROW EXECUTE FUNCTION check_quote_child_same_org();
--> statement-breakpoint
-- Lifecycle: created → validated | voided; validated → issued | voided;
-- issued → bound | expired | voided; bound → bound (multi_use, up to max_uses) | consumed | voided;
-- consumed, expired and voided are final. The quote row is locked, so two writers queue up.
CREATE OR REPLACE FUNCTION check_quote_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  q tax_quotes%ROWTYPE;
  prev text;
  prev_seq integer;
  bound_count integer;
BEGIN
  SELECT * INTO q FROM tax_quotes WHERE quote_id = NEW.quote_id FOR UPDATE;
  IF q.org_id IS DISTINCT FROM NEW.org_id THEN PERFORM reject_cross_org('quote_id'); END IF;
  SELECT state, seq INTO prev, prev_seq FROM quote_events
    WHERE quote_id = NEW.quote_id ORDER BY seq DESC LIMIT 1;
  NEW.seq := coalesce(prev_seq, 0) + 1;
  IF NOT (
    (prev IS NULL AND NEW.state = 'created') OR
    (prev = 'created' AND NEW.state IN ('validated', 'voided')) OR
    (prev = 'validated' AND NEW.state IN ('issued', 'voided')) OR
    (prev = 'issued' AND NEW.state IN ('bound', 'expired', 'voided')) OR
    (prev = 'bound' AND NEW.state IN ('bound', 'consumed', 'voided'))
  ) THEN
    RAISE EXCEPTION 'quote %: % → % is not allowed', NEW.quote_id, coalesce(prev, '(none)'), NEW.state
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state = 'bound' THEN
    IF NEW.occurred_at > q.expires_at THEN
      RAISE EXCEPTION 'quote %: cannot bind after it expired', NEW.quote_id USING ERRCODE = 'check_violation';
    END IF;
    SELECT count(*) INTO bound_count FROM quote_events WHERE quote_id = NEW.quote_id AND state = 'bound';
    IF bound_count >= coalesce(q.max_uses, 1) THEN
      RAISE EXCEPTION 'quote %: already bound % time(s) (% use)', NEW.quote_id, bound_count, q.use_policy
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER quote_events_check BEFORE INSERT ON "quote_events"
  FOR EACH ROW EXECUTE FUNCTION check_quote_event();
--> statement-breakpoint
-- A `bound` binding needs a quote that can still be bound: issued (or bound and multi_use with
-- uses left) and not expired. A single_use quote has at most one `bound` binding.
CREATE OR REPLACE FUNCTION check_quote_binding() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  q tax_quotes%ROWTYPE;
  state_now text;
  bound_count integer;
BEGIN
  SELECT * INTO q FROM tax_quotes WHERE quote_id = NEW.quote_id FOR UPDATE;
  IF q.org_id IS DISTINCT FROM NEW.org_id THEN PERFORM reject_cross_org('quote_id'); END IF;
  IF (SELECT org_id FROM transactions WHERE id = NEW.transaction_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM reject_cross_org('transaction_id');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM tax_quote_options o WHERE o.quote_id = NEW.quote_id AND o.option_index = NEW.option_index) THEN
    RAISE EXCEPTION 'quote %: no option %', NEW.quote_id, NEW.option_index USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.result = 'bound' THEN
    SELECT state INTO state_now FROM quote_events WHERE quote_id = NEW.quote_id ORDER BY seq DESC LIMIT 1;
    SELECT count(*) INTO bound_count FROM quote_bindings WHERE quote_id = NEW.quote_id AND result = 'bound';
    IF NOT (state_now = 'issued' OR (state_now = 'bound' AND q.use_policy = 'multi_use'))
       OR bound_count >= coalesce(q.max_uses, 1)
       OR NEW.checked_at > q.expires_at THEN
      RAISE EXCEPTION 'quote %: cannot be bound (state %, % binding(s), expires %)',
        NEW.quote_id, coalesce(state_now, '(none)'), bound_count, q.expires_at USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER quote_bindings_check BEFORE INSERT ON "quote_bindings"
  FOR EACH ROW EXECUTE FUNCTION check_quote_binding();
