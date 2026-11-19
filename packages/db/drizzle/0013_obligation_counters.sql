CREATE TABLE "obligation_counter_entries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"counter" text NOT NULL,
	"period_year" integer NOT NULL,
	"amount_eur_num" numeric NOT NULL,
	"amount_eur_den" numeric NOT NULL,
	"source_kind" text NOT NULL,
	"source_id" text NOT NULL,
	"entry_kind" text NOT NULL,
	"reverses_entry_id" uuid,
	"effective_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "obligation_counter_entries_source_key" UNIQUE("org_id","counter","source_id","entry_kind"),
	CONSTRAINT "obligation_counter_entries_amount_eur_num_integer" CHECK ("obligation_counter_entries"."amount_eur_num" = trunc("obligation_counter_entries"."amount_eur_num")),
	CONSTRAINT "obligation_counter_entries_amount_eur_den_integer" CHECK ("obligation_counter_entries"."amount_eur_den" = trunc("obligation_counter_entries"."amount_eur_den")),
	CONSTRAINT "obligation_counter_entries_amount_eur_den_positive" CHECK ("obligation_counter_entries"."amount_eur_den" > 0),
	CONSTRAINT "obligation_counter_entries_amount_nonneg" CHECK ("obligation_counter_entries"."amount_eur_num" >= 0),
	CONSTRAINT "obligation_counter_entries_counter_format" CHECK ("obligation_counter_entries"."counter" ~ '^[a-z0-9_]+(:[A-Z]{2})?$'),
	CONSTRAINT "obligation_counter_entries_year_range" CHECK ("obligation_counter_entries"."period_year" BETWEEN 2000 AND 2200),
	CONSTRAINT "obligation_counter_entries_source_kind_known" CHECK ("obligation_counter_entries"."source_kind" IN ('determination', 'transaction', 'manual_adjustment')),
	CONSTRAINT "obligation_counter_entries_entry_kind_known" CHECK ("obligation_counter_entries"."entry_kind" IN ('add', 'reverse')),
	CONSTRAINT "obligation_counter_entries_reverse_ref" CHECK (("obligation_counter_entries"."entry_kind" = 'reverse') = ("obligation_counter_entries"."reverses_entry_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "obligation_snapshots" (
	"id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"counter" text NOT NULL,
	"as_of" timestamp with time zone NOT NULL,
	"known_at" timestamp with time zone NOT NULL,
	"current_year_total_num" numeric NOT NULL,
	"current_year_total_den" numeric NOT NULL,
	"previous_year_total_num" numeric NOT NULL,
	"previous_year_total_den" numeric NOT NULL,
	"threshold_eur_num" numeric NOT NULL,
	"threshold_eur_den" numeric NOT NULL,
	"threshold_rule_id" text NOT NULL,
	"status" text NOT NULL,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "obligation_snapshots_current_year_total_num_integer" CHECK ("obligation_snapshots"."current_year_total_num" = trunc("obligation_snapshots"."current_year_total_num")),
	CONSTRAINT "obligation_snapshots_current_year_total_den_integer" CHECK ("obligation_snapshots"."current_year_total_den" = trunc("obligation_snapshots"."current_year_total_den")),
	CONSTRAINT "obligation_snapshots_current_year_total_den_positive" CHECK ("obligation_snapshots"."current_year_total_den" > 0),
	CONSTRAINT "obligation_snapshots_previous_year_total_num_integer" CHECK ("obligation_snapshots"."previous_year_total_num" = trunc("obligation_snapshots"."previous_year_total_num")),
	CONSTRAINT "obligation_snapshots_previous_year_total_den_integer" CHECK ("obligation_snapshots"."previous_year_total_den" = trunc("obligation_snapshots"."previous_year_total_den")),
	CONSTRAINT "obligation_snapshots_previous_year_total_den_positive" CHECK ("obligation_snapshots"."previous_year_total_den" > 0),
	CONSTRAINT "obligation_snapshots_threshold_eur_num_integer" CHECK ("obligation_snapshots"."threshold_eur_num" = trunc("obligation_snapshots"."threshold_eur_num")),
	CONSTRAINT "obligation_snapshots_threshold_eur_den_integer" CHECK ("obligation_snapshots"."threshold_eur_den" = trunc("obligation_snapshots"."threshold_eur_den")),
	CONSTRAINT "obligation_snapshots_threshold_eur_den_positive" CHECK ("obligation_snapshots"."threshold_eur_den" > 0),
	CONSTRAINT "obligation_snapshots_counter_format" CHECK ("obligation_snapshots"."counter" ~ '^[a-z0-9_]+(:[A-Z]{2})?$'),
	CONSTRAINT "obligation_snapshots_status_known" CHECK ("obligation_snapshots"."status" IN ('below', 'approaching', 'exceeded'))
);
--> statement-breakpoint
ALTER TABLE "obligation_counter_entries" ADD CONSTRAINT "obligation_counter_entries_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "obligation_counter_entries" ADD CONSTRAINT "obligation_counter_entries_reverses_entry_id_obligation_counter_entries_id_fk" FOREIGN KEY ("reverses_entry_id") REFERENCES "public"."obligation_counter_entries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "obligation_snapshots" ADD CONSTRAINT "obligation_snapshots_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "obligation_counter_entries_lookup_idx" ON "obligation_counter_entries" USING btree ("org_id","counter","period_year");--> statement-breakpoint
CREATE INDEX "obligation_snapshots_lookup_idx" ON "obligation_snapshots" USING btree ("org_id","counter","computed_at");
--> statement-breakpoint
-- Brief 15 PR C. Counter entries and snapshots: append-only, tenant-isolated.
GRANT SELECT, INSERT ON obligation_counter_entries, obligation_snapshots TO levyrail_app;
--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['obligation_counter_entries', 'obligation_snapshots'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I TO levyrail_app USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id))', t || '_tenant', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION reject_append_only_change()', t || '_append_only', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change()', t || '_append_only_truncate', t);
  END LOOP;
END
$$;
--> statement-breakpoint
-- A reversal undoes an `add` of the same org, counter and year.
CREATE OR REPLACE FUNCTION check_counter_reversal() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE o obligation_counter_entries%ROWTYPE;
BEGIN
  IF NEW.reverses_entry_id IS NOT NULL THEN
    SELECT * INTO o FROM obligation_counter_entries WHERE id = NEW.reverses_entry_id;
    IF o.id IS NULL OR o.org_id <> NEW.org_id THEN PERFORM reject_cross_org('reverses_entry_id'); END IF;
    IF o.entry_kind <> 'add' OR o.counter <> NEW.counter OR o.period_year <> NEW.period_year THEN
      RAISE EXCEPTION 'obligation_counter_entries: a reversal must undo an add of the same counter and year'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER obligation_counter_entries_reversal BEFORE INSERT ON "obligation_counter_entries"
  FOR EACH ROW EXECUTE FUNCTION check_counter_reversal();
