-- 1. References must stay inside one tenant. Foreign keys alone do not check org_id,
--    so an org that knew another org's UUIDs could link to its rows. SECURITY DEFINER
--    so the check sees the referenced row whatever the caller's row-level security.
CREATE OR REPLACE FUNCTION reject_cross_org(what text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'cross-tenant reference: % belongs to another organization', what
    USING ERRCODE = 'foreign_key_violation';
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION check_transaction_same_org() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.buyer_party_id IS NOT NULL AND
     (SELECT org_id FROM parties WHERE id = NEW.buyer_party_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM reject_cross_org('buyer_party_id');
  END IF;
  IF NEW.agent_id IS NOT NULL AND
     (SELECT p.org_id FROM agents a JOIN parties p ON p.id = a.owner_party_id WHERE a.id = NEW.agent_id)
       IS DISTINCT FROM NEW.org_id THEN
    PERFORM reject_cross_org('agent_id');
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER transactions_same_org BEFORE INSERT OR UPDATE ON "transactions"
  FOR EACH ROW EXECUTE FUNCTION check_transaction_same_org();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION check_observation_same_org() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF (SELECT org_id FROM raw_events WHERE id = NEW.raw_event_id) IS DISTINCT FROM
     (SELECT org_id FROM transactions WHERE id = NEW.transaction_id) THEN
    PERFORM reject_cross_org('raw_event_id');
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER observations_same_org BEFORE INSERT ON "observations"
  FOR EACH ROW EXECUTE FUNCTION check_observation_same_org();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION check_ledger_same_org() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.transaction_id IS NOT NULL AND
     (SELECT org_id FROM transactions WHERE id = NEW.transaction_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM reject_cross_org('transaction_id');
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER ledger_entries_same_org BEFORE INSERT ON "ledger_entries"
  FOR EACH ROW EXECUTE FUNCTION check_ledger_same_org();
--> statement-breakpoint
-- Ownership never moves: otherwise rows linked above could end up in different tenants.
CREATE OR REPLACE FUNCTION reject_owner_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF to_jsonb(NEW) -> TG_ARGV[0] IS DISTINCT FROM to_jsonb(OLD) -> TG_ARGV[0] THEN
    RAISE EXCEPTION '%.% cannot be changed', TG_TABLE_NAME, TG_ARGV[0]
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER parties_org_id_fixed BEFORE UPDATE ON "parties"
  FOR EACH ROW EXECUTE FUNCTION reject_owner_change('org_id');
--> statement-breakpoint
CREATE TRIGGER transactions_org_id_fixed BEFORE UPDATE ON "transactions"
  FOR EACH ROW EXECUTE FUNCTION reject_owner_change('org_id');
--> statement-breakpoint
CREATE TRIGGER agents_owner_fixed BEFORE UPDATE ON "agents"
  FOR EACH ROW EXECUTE FUNCTION reject_owner_change('owner_party_id');
--> statement-breakpoint
CREATE TRIGGER identifiers_party_fixed BEFORE UPDATE ON "identifiers"
  FOR EACH ROW EXECUTE FUNCTION reject_owner_change('party_id');
--> statement-breakpoint
-- 2. Bitemporal tables are append-only too: a correction is a new row with a later
--    recorded_at, so "what did we know on date X" stays answerable.
REVOKE UPDATE, DELETE ON "tax_registrations", "party_tax_ids" FROM levyrail_app;
--> statement-breakpoint
CREATE TRIGGER tax_registrations_append_only BEFORE UPDATE OR DELETE ON "tax_registrations"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER tax_registrations_append_only_truncate BEFORE TRUNCATE ON "tax_registrations"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER party_tax_ids_append_only BEFORE UPDATE OR DELETE ON "party_tax_ids"
  FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER party_tax_ids_append_only_truncate BEFORE TRUNCATE ON "party_tax_ids"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_append_only_change();
