-- Brief 11 (B): canonical identifiers. See docs/decisions/2026-11-18-dinh-danh-va-supply.md.
-- 1. transactions.asset_code (a symbol) -> asset_id (canonical CAIP-19) + asset_registry_version.
--    Existing rows are mapped only where the mapping is certain; anything else stops the
--    migration with the list of rows to map by hand. Nothing is guessed.
ALTER TABLE "transactions" ADD COLUMN "asset_id" text;--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "asset_registry_version" text;--> statement-breakpoint
CREATE TEMPORARY TABLE "asset_code_map" (code text, decimals integer, network text, asset_id text);--> statement-breakpoint
-- Asset registry 2026-11-18.1 (packages/assets/registry/assets.yaml). network NULL = fiat.
INSERT INTO "asset_code_map" VALUES
  ('USDC', 6, 'eip155:8453', 'eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'),
  ('USDC', 6, 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'),
  ('EURC', 6, 'eip155:8453', 'eip155:8453/erc20:0x60a3e35cc302bfa44cb288bc5a4f316fdb1adb42'),
  ('EURC', 6, 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr'),
  ('EUR', 2, NULL, 'swift:0/iso4217:EUR'), ('PLN', 2, NULL, 'swift:0/iso4217:PLN'),
  ('CZK', 2, NULL, 'swift:0/iso4217:CZK'), ('DKK', 2, NULL, 'swift:0/iso4217:DKK'),
  ('HUF', 2, NULL, 'swift:0/iso4217:HUF'), ('RON', 2, NULL, 'swift:0/iso4217:RON'),
  ('SEK', 2, NULL, 'swift:0/iso4217:SEK'), ('GBP', 2, NULL, 'swift:0/iso4217:GBP'),
  ('CHF', 2, NULL, 'swift:0/iso4217:CHF'), ('NOK', 2, NULL, 'swift:0/iso4217:NOK'),
  ('AUD', 2, NULL, 'swift:0/iso4217:AUD'), ('NZD', 2, NULL, 'swift:0/iso4217:NZD'),
  ('SGD', 2, NULL, 'swift:0/iso4217:SGD'), ('JPY', 0, NULL, 'swift:0/iso4217:JPY'),
  ('KRW', 0, NULL, 'swift:0/iso4217:KRW'), ('CAD', 2, NULL, 'swift:0/iso4217:CAD'),
  ('INR', 2, NULL, 'swift:0/iso4217:INR'), ('USD', 2, NULL, 'swift:0/iso4217:USD');--> statement-breakpoint
-- Fiat: the ISO code and its decimals identify the currency.
UPDATE "transactions" t SET "asset_id" = m.asset_id, "asset_registry_version" = '2026-11-18.1'
  FROM "asset_code_map" m
  WHERE m.network IS NULL AND m.code = t.asset_code AND m.decimals = t.asset_decimals;--> statement-breakpoint
-- Tokens: a symbol is only certain together with the network the x402 connector recorded.
UPDATE "transactions" t SET "asset_id" = m.asset_id, "asset_registry_version" = '2026-11-18.1'
  FROM "asset_code_map" m
  WHERE t.asset_id IS NULL AND t.rail = 'x402' AND m.network IS NOT NULL
    AND m.code = t.asset_code AND m.decimals = t.asset_decimals
    AND m.network = (SELECT o.correlation_keys ->> 'network' FROM observations o
                     WHERE o.transaction_id = t.id ORDER BY o.observed_at, o.id LIMIT 1);--> statement-breakpoint
DO $$
DECLARE unmapped text;
BEGIN
  SELECT string_agg(format('%s/%s on rail %s (%s rows)', asset_code, asset_decimals, rail, n), '; ')
    INTO unmapped
    FROM (SELECT asset_code, asset_decimals, rail, count(*) AS n FROM transactions
          WHERE asset_id IS NULL GROUP BY 1, 2, 3) x;
  IF unmapped IS NOT NULL THEN
    RAISE EXCEPTION 'cannot map asset_code to a CAIP-19 asset_id without guessing: %', unmapped
      USING HINT = 'Set transactions.asset_id and asset_registry_version for these rows by hand, then rerun.';
  END IF;
END
$$;--> statement-breakpoint
DROP TABLE "asset_code_map";--> statement-breakpoint
ALTER TABLE "transactions" ALTER COLUMN "asset_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "transactions" ALTER COLUMN "asset_registry_version" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "transactions" DROP COLUMN "asset_code";--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_asset_id_caip19" CHECK ("transactions"."asset_id" ~ '^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}/[-a-z0-9]{3,8}:[-.%a-zA-Z0-9]{1,128}$');--> statement-breakpoint
-- 2. identifiers per org (docs/decisions/2026-11-17-x402.md: one wallet paying two sellers
--    could only be linked by the first). Unique per (org, kind, namespace, value) instead.
ALTER TABLE "identifiers" DROP CONSTRAINT "identifiers_kind_namespace_value_key";--> statement-breakpoint
ALTER TABLE "identifiers" ADD COLUMN "org_id" uuid;--> statement-breakpoint
UPDATE "identifiers" i SET "org_id" = p.org_id FROM "parties" p WHERE p.id = i.party_id;--> statement-breakpoint
DO $$
DECLARE bad text;
BEGIN
  SELECT string_agg(format('%s:%s', namespace, value), ', ') INTO bad FROM identifiers
    WHERE kind = 'wallet' AND NOT (
      (namespace ~ '^eip155:(0|[1-9][0-9]{0,31})$' AND value ~ '^0x[0-9a-f]{40}$') OR
      (namespace ~ '^solana:[1-9A-HJ-NP-Za-km-z]{32}$' AND value ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'));
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'wallet identifiers that are not canonical CAIP-10 (namespace = CAIP-2 chain, EVM address in lower case): %', bad
      USING HINT = 'Map each namespace to its CAIP-2 chain id by hand; it is not guessed.';
  END IF;
END
$$;--> statement-breakpoint
ALTER TABLE "identifiers" ALTER COLUMN "org_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "identifiers" ADD CONSTRAINT "identifiers_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identifiers" ADD CONSTRAINT "identifiers_org_id_kind_namespace_value_key" UNIQUE("org_id","kind","namespace","value");--> statement-breakpoint
ALTER TABLE "identifiers" ADD CONSTRAINT "identifiers_wallet_caip10" CHECK ("identifiers"."kind" <> 'wallet' OR ("identifiers"."namespace" ~ '^eip155:(0|[1-9][0-9]{0,31})$' AND "identifiers"."value" ~ '^0x[0-9a-f]{40}$') OR ("identifiers"."namespace" ~ '^solana:[1-9A-HJ-NP-Za-km-z]{32}$' AND "identifiers"."value" ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'));--> statement-breakpoint
-- org_id must equal the party's org (same pattern as migration 0003) and never moves.
CREATE OR REPLACE FUNCTION check_identifier_same_org() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF (SELECT org_id FROM parties WHERE id = NEW.party_id) IS DISTINCT FROM NEW.org_id THEN
    PERFORM reject_cross_org('party_id');
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER identifiers_same_org BEFORE INSERT OR UPDATE ON "identifiers"
  FOR EACH ROW EXECUTE FUNCTION check_identifier_same_org();--> statement-breakpoint
CREATE TRIGGER identifiers_org_id_fixed BEFORE UPDATE ON "identifiers"
  FOR EACH ROW EXECUTE FUNCTION reject_owner_change('org_id');--> statement-breakpoint
DROP POLICY identifiers_tenant ON "identifiers";--> statement-breakpoint
CREATE POLICY identifiers_tenant ON "identifiers" TO levyrail_app
  USING (app_org_visible(org_id)) WITH CHECK (app_org_visible(org_id));
