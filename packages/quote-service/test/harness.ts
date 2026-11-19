import { PGlite } from "@electric-sql/pglite";
import type { QuoteRequest } from "@levyrail/contracts";
import * as schema from "@levyrail/db";
import { type Db, MIGRATIONS_FOLDER, organizations, recordTaxSetting } from "@levyrail/db";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import {
  FakeFx,
  FakeRulePacks,
  FakeSettings,
  PegParityValuation,
  type QuoteServiceDeps,
  generateSigningKey,
  systemIds,
  unavailableTaxProfiles,
  unknownObligations,
} from "../src/index.js";
import { fixturePack } from "./packs.js";

export const USDC_BASE = "eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
export const USDC_SOL =
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const NOW = new Date("2026-11-19T10:00:00Z");

export async function freshDb(): Promise<{ client: PGlite; db: Db; org: string }> {
  const client = new PGlite();
  const db = drizzle(client, { schema }) as unknown as Db;
  await migrate(drizzle(client, { schema }), { migrationsFolder: MIGRATIONS_FOLDER });
  const [o] = await db.insert(organizations).values({ kind: "seller", name: "Seller" }).returning();
  if (o === undefined) throw new Error("no org");
  return { client, db, org: o.id };
}

/** PL rules (fake): 23 %, PLN, NBP on the previous business day. FAKE, NOT LAW. */
export const plPack = () =>
  fixturePack("PL", {
    "tax.currency": "PLN",
    "tax.electronic_services_rate": "0.23",
    "fx.invoice.source": "NBP",
    "evidence.accepted": ["ip_country", "billing_country", "declared_country"],
  });

export const POLICY = {
  establishment_country: "PL",
  vat_id: "PL5260250995",
  ess_classification: "ess",
  ess_evidence_ref: "seller-declared-1",
};

export async function deps(
  db: Db,
  over: Partial<QuoteServiceDeps> & { policy?: unknown } = {},
): Promise<QuoteServiceDeps> {
  const { policy, ...rest } = over;
  return {
    db,
    rulePacks: new FakeRulePacks({ PL: plPack() }),
    settings: new FakeSettings({ quote_policy: policy === undefined ? POLICY : policy }),
    fx: new FakeFx({
      "NBP:USD/PLN": { rate: "4", rateDate: "2026-11-18" },
      "NBP:EUR/PLN": { rate: "43/10", rateDate: "2026-11-18" },
    }),
    valuation: new PegParityValuation(),
    taxProfiles: unavailableTaxProfiles,
    obligations: unknownObligations,
    signingKey: await generateSigningKey(),
    clock: { now: () => NOW },
    ids: systemIds,
    receiptBaseUrl: "https://api.levyrail.test",
    ...rest,
  };
}

export const request = (over: Partial<QuoteRequest> = {}): QuoteRequest => ({
  resource: "https://seller.example/api/data",
  supply_type: "api_call",
  price_includes_tax: false,
  options: [
    {
      scheme: "exact",
      network: "eip155:8453",
      asset_id: USDC_BASE,
      decimals: 6,
      pay_to: "eip155:8453:0x1111111111111111111111111111111111111111",
      price_atomic: "1000000",
    },
  ],
  buyer_evidence: { ip_country: "PL", declared_country: "PL" },
  tax_profile_token: null,
  declared_tax_id: null,
  requested_at: NOW.toISOString(),
  ...over,
});

export { recordTaxSetting };

export function must<T>(x: T | null | undefined): T {
  if (x === null || x === undefined) throw new Error("expected a value");
  return x;
}
