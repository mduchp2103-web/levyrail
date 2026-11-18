CREATE TABLE "allocations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"transaction_id" uuid NOT NULL,
	"supply_id" uuid NOT NULL,
	"amount_minor" numeric NOT NULL,
	"asset_id" text NOT NULL,
	"asset_decimals" integer NOT NULL,
	"kind" text NOT NULL,
	"reverses_allocation_id" uuid,
	"fx_rate_num" numeric,
	"fx_rate_den" numeric,
	"fx_source" text,
	"fx_ref" text,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "allocations_transaction_supply_kind_key" UNIQUE("transaction_id","supply_id","kind"),
	CONSTRAINT "allocations_reverses_allocation_id_key" UNIQUE("reverses_allocation_id"),
	CONSTRAINT "allocations_amount_minor_integer" CHECK ("allocations"."amount_minor" = trunc("allocations"."amount_minor")),
	CONSTRAINT "allocations_amount_minor_positive" CHECK ("allocations"."amount_minor" > 0),
	CONSTRAINT "allocations_asset_id_caip19" CHECK ("allocations"."asset_id" ~ '^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}/[-a-z0-9]{3,8}:[-.%a-zA-Z0-9]{1,128}$'),
	CONSTRAINT "allocations_asset_decimals_range" CHECK ("allocations"."asset_decimals" BETWEEN 0 AND 36),
	CONSTRAINT "allocations_kind_known" CHECK ("allocations"."kind" IN ('payment', 'refund', 'chargeback', 'reversal')),
	CONSTRAINT "allocations_reversal_reference" CHECK (("allocations"."kind" = 'reversal') = ("allocations"."reverses_allocation_id" IS NOT NULL)),
	CONSTRAINT "allocations_fx_all_or_none" CHECK (("allocations"."fx_rate_num" IS NULL AND "allocations"."fx_rate_den" IS NULL AND "allocations"."fx_source" IS NULL AND "allocations"."fx_ref" IS NULL) OR ("allocations"."fx_rate_num" IS NOT NULL AND "allocations"."fx_rate_den" IS NOT NULL AND "allocations"."fx_source" IS NOT NULL AND "allocations"."fx_ref" IS NOT NULL AND "allocations"."fx_rate_num" > 0 AND "allocations"."fx_rate_den" > 0 AND "allocations"."fx_rate_num" = trunc("allocations"."fx_rate_num") AND "allocations"."fx_rate_den" = trunc("allocations"."fx_rate_den")))
);
--> statement-breakpoint
CREATE TABLE "payout_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"payout_id" uuid NOT NULL,
	"settlement_id" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payout_items_settlement_id_key" UNIQUE("settlement_id")
);
--> statement-breakpoint
CREATE TABLE "payouts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"payout_ref" text NOT NULL,
	"kind" text NOT NULL,
	"amount_minor" numeric NOT NULL,
	"fee_minor" numeric NOT NULL,
	"asset_id" text NOT NULL,
	"asset_decimals" integer NOT NULL,
	"paid_at" timestamp with time zone,
	"bank_statement_ref" text,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payouts_org_id_provider_payout_ref_kind_key" UNIQUE("org_id","provider","payout_ref","kind"),
	CONSTRAINT "payouts_amount_minor_integer" CHECK ("payouts"."amount_minor" = trunc("payouts"."amount_minor")),
	CONSTRAINT "payouts_fee_minor_integer" CHECK ("payouts"."fee_minor" = trunc("payouts"."fee_minor")),
	CONSTRAINT "payouts_amount_nonnegative" CHECK ("payouts"."amount_minor" >= 0),
	CONSTRAINT "payouts_fee_nonnegative" CHECK ("payouts"."fee_minor" >= 0),
	CONSTRAINT "payouts_asset_id_caip19" CHECK ("payouts"."asset_id" ~ '^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}/[-a-z0-9]{3,8}:[-.%a-zA-Z0-9]{1,128}$'),
	CONSTRAINT "payouts_asset_decimals_range" CHECK ("payouts"."asset_decimals" BETWEEN 0 AND 36),
	CONSTRAINT "payouts_kind_known" CHECK ("payouts"."kind" IN ('initiated', 'paid', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "settlements" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"transaction_id" uuid NOT NULL,
	"rail" "rail" NOT NULL,
	"network" text,
	"settlement_ref" text NOT NULL,
	"kind" text NOT NULL,
	"reverses_settlement_id" uuid,
	"gross_minor" numeric NOT NULL,
	"fee_minor" numeric NOT NULL,
	"net_minor" numeric NOT NULL,
	"asset_id" text NOT NULL,
	"asset_decimals" integer NOT NULL,
	"settled_at" timestamp with time zone NOT NULL,
	"finality" text NOT NULL,
	"finality_details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"source" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "settlements_natural_key" UNIQUE("org_id","rail","settlement_ref","kind","source","finality"),
	CONSTRAINT "settlements_gross_minor_integer" CHECK ("settlements"."gross_minor" = trunc("settlements"."gross_minor")),
	CONSTRAINT "settlements_fee_minor_integer" CHECK ("settlements"."fee_minor" = trunc("settlements"."fee_minor")),
	CONSTRAINT "settlements_net_minor_integer" CHECK ("settlements"."net_minor" = trunc("settlements"."net_minor")),
	CONSTRAINT "settlements_fee_nonnegative" CHECK ("settlements"."fee_minor" >= 0),
	CONSTRAINT "settlements_net_is_gross_minus_fee" CHECK ("settlements"."net_minor" = "settlements"."gross_minor" - "settlements"."fee_minor"),
	CONSTRAINT "settlements_network_caip2" CHECK ("settlements"."network" IS NULL OR "settlements"."network" ~ '^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$'),
	CONSTRAINT "settlements_asset_id_caip19" CHECK ("settlements"."asset_id" ~ '^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}/[-a-z0-9]{3,8}:[-.%a-zA-Z0-9]{1,128}$'),
	CONSTRAINT "settlements_asset_decimals_range" CHECK ("settlements"."asset_decimals" BETWEEN 0 AND 36),
	CONSTRAINT "settlements_kind_known" CHECK ("settlements"."kind" IN ('confirmed', 'reversed')),
	CONSTRAINT "settlements_finality_known" CHECK ("settlements"."finality" IN ('reported', 'pending', 'confirmed', 'finalized')),
	CONSTRAINT "settlements_source_known" CHECK ("settlements"."source" IN ('facilitator', 'chain', 'psp')),
	CONSTRAINT "settlements_reversal_reference" CHECK (("settlements"."kind" = 'reversed') = ("settlements"."reverses_settlement_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "supplies" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"external_ref" text NOT NULL,
	"supplied_at" timestamp with time zone NOT NULL,
	"period_start" timestamp with time zone,
	"period_end" timestamp with time zone,
	"supply_type" text NOT NULL,
	"description" text,
	"quantity_num" numeric DEFAULT 1 NOT NULL,
	"quantity_den" numeric DEFAULT 1 NOT NULL,
	"price_minor" numeric NOT NULL,
	"price_asset_id" text NOT NULL,
	"price_asset_decimals" integer NOT NULL,
	"price_includes_tax" boolean NOT NULL,
	"buyer_party_id" uuid,
	"agent_id" uuid,
	"fulfillment_ref" text,
	"source" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "supplies_org_id_external_ref_key" UNIQUE("org_id","external_ref"),
	CONSTRAINT "supplies_price_minor_integer" CHECK ("supplies"."price_minor" = trunc("supplies"."price_minor")),
	CONSTRAINT "supplies_price_minor_nonnegative" CHECK ("supplies"."price_minor" >= 0),
	CONSTRAINT "supplies_quantity_num_integer" CHECK ("supplies"."quantity_num" = trunc("supplies"."quantity_num")),
	CONSTRAINT "supplies_quantity_den_integer" CHECK ("supplies"."quantity_den" = trunc("supplies"."quantity_den")),
	CONSTRAINT "supplies_quantity_den_positive" CHECK ("supplies"."quantity_den" > 0),
	CONSTRAINT "supplies_price_asset_id_caip19" CHECK ("supplies"."price_asset_id" ~ '^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}/[-a-z0-9]{3,8}:[-.%a-zA-Z0-9]{1,128}$'),
	CONSTRAINT "supplies_price_asset_decimals_range" CHECK ("supplies"."price_asset_decimals" BETWEEN 0 AND 36),
	CONSTRAINT "supplies_period" CHECK (("supplies"."period_start" IS NULL) = ("supplies"."period_end" IS NULL) AND ("supplies"."period_start" IS NULL OR "supplies"."period_start" <= "supplies"."period_end"))
);
--> statement-breakpoint
CREATE TABLE "supply_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"supply_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"reason" text,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "supply_events_supply_id_kind_occurred_at_key" UNIQUE("supply_id","kind","occurred_at"),
	CONSTRAINT "supply_events_kind_known" CHECK ("supply_events"."kind" IN ('fulfilled', 'cancelled', 'adjusted'))
);
--> statement-breakpoint
ALTER TABLE "allocations" ADD CONSTRAINT "allocations_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "allocations" ADD CONSTRAINT "allocations_transaction_id_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "allocations" ADD CONSTRAINT "allocations_supply_id_supplies_id_fk" FOREIGN KEY ("supply_id") REFERENCES "public"."supplies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "allocations" ADD CONSTRAINT "allocations_reverses_allocation_id_allocations_id_fk" FOREIGN KEY ("reverses_allocation_id") REFERENCES "public"."allocations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payout_items" ADD CONSTRAINT "payout_items_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payout_items" ADD CONSTRAINT "payout_items_payout_id_payouts_id_fk" FOREIGN KEY ("payout_id") REFERENCES "public"."payouts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payout_items" ADD CONSTRAINT "payout_items_settlement_id_settlements_id_fk" FOREIGN KEY ("settlement_id") REFERENCES "public"."settlements"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payouts" ADD CONSTRAINT "payouts_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlements" ADD CONSTRAINT "settlements_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlements" ADD CONSTRAINT "settlements_transaction_id_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlements" ADD CONSTRAINT "settlements_reverses_settlement_id_settlements_id_fk" FOREIGN KEY ("reverses_settlement_id") REFERENCES "public"."settlements"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplies" ADD CONSTRAINT "supplies_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplies" ADD CONSTRAINT "supplies_buyer_party_id_parties_id_fk" FOREIGN KEY ("buyer_party_id") REFERENCES "public"."parties"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplies" ADD CONSTRAINT "supplies_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supply_events" ADD CONSTRAINT "supply_events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supply_events" ADD CONSTRAINT "supply_events_supply_id_supplies_id_fk" FOREIGN KEY ("supply_id") REFERENCES "public"."supplies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "allocations_supply_idx" ON "allocations" USING btree ("supply_id");--> statement-breakpoint
CREATE INDEX "payout_items_payout_idx" ON "payout_items" USING btree ("payout_id");--> statement-breakpoint
CREATE INDEX "settlements_transaction_idx" ON "settlements" USING btree ("transaction_id");

--> statement-breakpoint
-- Brief 11 PR C. Every new table is append-only, tenant-isolated, and refuses cross-tenant references.
GRANT SELECT, INSERT ON supplies, supply_events, allocations, settlements, payouts, payout_items TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "supplies" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY supplies_tenant ON "supplies" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER supplies_append_only BEFORE UPDATE OR DELETE ON "supplies"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER supplies_append_only_truncate BEFORE TRUNCATE ON "supplies"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
ALTER TABLE "supply_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY supply_events_tenant ON "supply_events" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER supply_events_append_only BEFORE UPDATE OR DELETE ON "supply_events"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER supply_events_append_only_truncate BEFORE TRUNCATE ON "supply_events"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
ALTER TABLE "allocations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY allocations_tenant ON "allocations" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER allocations_append_only BEFORE UPDATE OR DELETE ON "allocations"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER allocations_append_only_truncate BEFORE TRUNCATE ON "allocations"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
ALTER TABLE "settlements" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY settlements_tenant ON "settlements" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER settlements_append_only BEFORE UPDATE OR DELETE ON "settlements"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER settlements_append_only_truncate BEFORE TRUNCATE ON "settlements"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
ALTER TABLE "payouts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY payouts_tenant ON "payouts" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER payouts_append_only BEFORE UPDATE OR DELETE ON "payouts"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER payouts_append_only_truncate BEFORE TRUNCATE ON "payouts"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
ALTER TABLE "payout_items" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY payout_items_tenant ON "payout_items" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE TRIGGER payout_items_append_only BEFORE UPDATE OR DELETE ON "payout_items"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER payout_items_append_only_truncate BEFORE TRUNCATE ON "payout_items"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
-- Same-tenant references (SECURITY DEFINER: the check sees the referenced row whatever the
-- caller's row-level security). Helper: the org of a row of `tbl`, or NULL.
CREATE OR REPLACE FUNCTION org_of(tbl regclass, row_id uuid) RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE o uuid;
BEGIN
  IF row_id IS NULL THEN RETURN NULL; END IF;
  IF tbl = 'agents'::regclass THEN
    SELECT p.org_id INTO o FROM agents a JOIN parties p ON p.id = a.owner_party_id WHERE a.id = row_id;
  ELSE
    EXECUTE format('SELECT org_id FROM %s WHERE id = $1', tbl) INTO o USING row_id;
  END IF;
  RETURN o;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION check_supply_same_org() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.buyer_party_id IS NOT NULL AND org_of('parties', NEW.buyer_party_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM reject_cross_org('buyer_party_id');
  END IF;
  IF NEW.agent_id IS NOT NULL AND org_of('agents', NEW.agent_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM reject_cross_org('agent_id');
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER supplies_same_org BEFORE INSERT ON "supplies"
  FOR EACH ROW EXECUTE FUNCTION check_supply_same_org();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION check_supply_event_same_org() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF org_of('supplies', NEW.supply_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM reject_cross_org('supply_id');
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER supply_events_same_org BEFORE INSERT ON "supply_events"
  FOR EACH ROW EXECUTE FUNCTION check_supply_event_same_org();
--> statement-breakpoint
-- Allocation rules. The money invariant: for each payment, the allocations (less their own
-- reversals) never total more than the payment. The payment row is locked first, so two
-- concurrent allocations to one payment are checked one after the other.
CREATE OR REPLACE FUNCTION check_allocation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  t transactions%ROWTYPE;
  s supplies%ROWTYPE;
  r allocations%ROWTYPE;
  used numeric;
BEGIN
  SELECT * INTO t FROM transactions WHERE id = NEW.transaction_id FOR UPDATE;
  IF t.org_id IS DISTINCT FROM NEW.org_id THEN PERFORM reject_cross_org('transaction_id'); END IF;
  SELECT * INTO s FROM supplies WHERE id = NEW.supply_id;
  IF s.org_id IS DISTINCT FROM NEW.org_id THEN PERFORM reject_cross_org('supply_id'); END IF;
  IF NEW.asset_id <> t.asset_id OR NEW.asset_decimals <> t.asset_decimals THEN
    RAISE EXCEPTION 'allocation asset %/% must be the payment asset %/%',
      NEW.asset_id, NEW.asset_decimals, t.asset_id, t.asset_decimals USING ERRCODE = 'check_violation';
  END IF;
  IF s.price_asset_id = NEW.asset_id AND NEW.fx_rate_num IS NOT NULL THEN
    RAISE EXCEPTION 'allocation: no exchange rate when the supply is priced in the payment asset'
      USING ERRCODE = 'check_violation';
  END IF;
  IF s.price_asset_id <> NEW.asset_id AND NEW.fx_rate_num IS NULL THEN
    RAISE EXCEPTION 'allocation: supply priced in % but paid in %: fx_rate_num/den, fx_source and fx_ref are required',
      s.price_asset_id, NEW.asset_id USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.kind = 'reversal' THEN
    SELECT * INTO r FROM allocations WHERE id = NEW.reverses_allocation_id;
    IF r.id IS NULL OR r.kind = 'reversal' OR r.transaction_id <> NEW.transaction_id OR r.supply_id <> NEW.supply_id THEN
      RAISE EXCEPTION 'allocation: a reversal must reverse an allocation of the same payment and supply'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.amount_minor > r.amount_minor THEN
      RAISE EXCEPTION 'allocation: reversal of % exceeds the allocation (%)', NEW.amount_minor, r.amount_minor
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF NEW.kind <> (CASE t.kind WHEN 'sale' THEN 'payment' ELSE t.kind::text END) THEN
      RAISE EXCEPTION 'allocation: kind % does not fit a % transaction', NEW.kind, t.kind
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT coalesce(sum(CASE WHEN kind = 'reversal' THEN -amount_minor ELSE amount_minor END), 0)
      INTO used FROM allocations WHERE transaction_id = NEW.transaction_id;
    IF used + NEW.amount_minor > t.amount_minor THEN
      RAISE EXCEPTION 'allocation: payment % would be allocated %, more than its amount % (already allocated %)',
        t.id, used + NEW.amount_minor, t.amount_minor, used USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER allocations_check BEFORE INSERT ON "allocations"
  FOR EACH ROW EXECUTE FUNCTION check_allocation();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION check_settlement() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE c settlements%ROWTYPE;
BEGIN
  IF org_of('transactions', NEW.transaction_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM reject_cross_org('transaction_id');
  END IF;
  IF NEW.kind = 'reversed' THEN
    SELECT * INTO c FROM settlements WHERE id = NEW.reverses_settlement_id;
    IF c.id IS NULL OR c.kind <> 'confirmed' OR c.org_id <> NEW.org_id OR c.transaction_id <> NEW.transaction_id THEN
      RAISE EXCEPTION 'settlement: reversed must reference a confirmed settlement of the same payment'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER settlements_check BEFORE INSERT ON "settlements"
  FOR EACH ROW EXECUTE FUNCTION check_settlement();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION check_payout_item_same_org() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF org_of('payouts', NEW.payout_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM reject_cross_org('payout_id');
  END IF;
  IF org_of('settlements', NEW.settlement_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM reject_cross_org('settlement_id');
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER payout_items_same_org BEFORE INSERT ON "payout_items"
  FOR EACH ROW EXECUTE FUNCTION check_payout_item_same_org();
