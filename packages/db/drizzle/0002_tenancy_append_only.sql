-- Tenant isolation (row-level security on app.org_id) and append-only enforcement.
-- Application role: not a table owner, no BYPASSRLS. Deployments grant it to a LOGIN user.
DO $$
BEGIN
  CREATE ROLE levyrail_app NOLOGIN NOSUPERUSER NOBYPASSRLS;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app_current_org_id() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.org_id', true), '')::uuid
$$;
--> statement-breakpoint
-- An org sees itself; a platform also sees sellers whose parent_org_id is the platform.
-- SECURITY DEFINER so the lookup on organizations is not itself filtered by RLS.
CREATE OR REPLACE FUNCTION app_org_visible(target uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT target = app_current_org_id()
    OR EXISTS (
      SELECT 1 FROM public.organizations o
      WHERE o.id = target AND o.parent_org_id = app_current_org_id()
    )
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_org_visible(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_org_visible(uuid), app_current_org_id() TO levyrail_app;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO levyrail_app;
--> statement-breakpoint
GRANT SELECT ON jurisdictions TO levyrail_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON fx_rates, rule_packs TO levyrail_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON organizations, tax_registrations, parties, party_tax_ids, identifiers, agents, transactions TO levyrail_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON raw_events, observations, evidence, tax_determinations, ledger_entries TO levyrail_app;
--> statement-breakpoint
ALTER TABLE "organizations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "tax_registrations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "parties" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "raw_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "transactions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "ledger_entries" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "party_tax_ids" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "identifiers" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "agents" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "observations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "evidence" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "tax_determinations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY organizations_tenant ON organizations TO levyrail_app
  USING (app_org_visible(id))
  WITH CHECK (id = app_current_org_id() OR parent_org_id = app_current_org_id());
--> statement-breakpoint
CREATE POLICY tax_registrations_tenant ON "tax_registrations" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE POLICY parties_tenant ON "parties" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE POLICY raw_events_tenant ON "raw_events" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE POLICY transactions_tenant ON "transactions" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE POLICY ledger_entries_tenant ON "ledger_entries" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
--> statement-breakpoint
CREATE POLICY party_tax_ids_tenant ON "party_tax_ids" TO levyrail_app
  USING (EXISTS (SELECT 1 FROM parties p WHERE p.id = party_id)) WITH CHECK (EXISTS (SELECT 1 FROM parties p WHERE p.id = party_id));
--> statement-breakpoint
CREATE POLICY identifiers_tenant ON "identifiers" TO levyrail_app
  USING (EXISTS (SELECT 1 FROM parties p WHERE p.id = party_id)) WITH CHECK (EXISTS (SELECT 1 FROM parties p WHERE p.id = party_id));
--> statement-breakpoint
CREATE POLICY agents_tenant ON "agents" TO levyrail_app
  USING (EXISTS (SELECT 1 FROM parties p WHERE p.id = owner_party_id)) WITH CHECK (EXISTS (SELECT 1 FROM parties p WHERE p.id = owner_party_id));
--> statement-breakpoint
CREATE POLICY observations_tenant ON "observations" TO levyrail_app
  USING (EXISTS (SELECT 1 FROM transactions x WHERE x.id = transaction_id)) WITH CHECK (EXISTS (SELECT 1 FROM transactions x WHERE x.id = transaction_id));
--> statement-breakpoint
CREATE POLICY evidence_tenant ON "evidence" TO levyrail_app
  USING (EXISTS (SELECT 1 FROM transactions x WHERE x.id = transaction_id)) WITH CHECK (EXISTS (SELECT 1 FROM transactions x WHERE x.id = transaction_id));
--> statement-breakpoint
CREATE POLICY tax_determinations_tenant ON "tax_determinations" TO levyrail_app
  USING (EXISTS (SELECT 1 FROM transactions x WHERE x.id = transaction_id)) WITH CHECK (EXISTS (SELECT 1 FROM transactions x WHERE x.id = transaction_id));
--> statement-breakpoint
-- Blocks UPDATE/DELETE/TRUNCATE for everyone, including the table owner.
CREATE OR REPLACE FUNCTION reject_append_only_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'table % is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
CREATE TRIGGER raw_events_append_only BEFORE UPDATE OR DELETE ON "raw_events"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER raw_events_append_only_truncate BEFORE TRUNCATE ON "raw_events"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER observations_append_only BEFORE UPDATE OR DELETE ON "observations"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER observations_append_only_truncate BEFORE TRUNCATE ON "observations"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER evidence_append_only BEFORE UPDATE OR DELETE ON "evidence"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER evidence_append_only_truncate BEFORE TRUNCATE ON "evidence"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER tax_determinations_append_only BEFORE UPDATE OR DELETE ON "tax_determinations"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER tax_determinations_append_only_truncate BEFORE TRUNCATE ON "tax_determinations"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER ledger_entries_append_only BEFORE UPDATE OR DELETE ON "ledger_entries"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER ledger_entries_append_only_truncate BEFORE TRUNCATE ON "ledger_entries"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
