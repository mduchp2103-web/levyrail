import { PGlite } from "@electric-sql/pglite";
import { count } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as schema from "@levyrail/db";
import { type Db, MIGRATIONS_FOLDER, organizations } from "@levyrail/db";
import { type Connector, type IngestOptions, type IngestResult, ingest } from "../src/index.js";

export interface TestDb {
  db: Db;
  /** Runs ingest as role levyrail_app, so row-level security applies as in production. */
  ingestAs: <I>(
    orgId: string,
    connector: Connector<I>,
    input: I,
    options?: IngestOptions,
  ) => Promise<IngestResult[]>;
  /** Owner view: row counts per table across all orgs. */
  counts: () => Promise<Record<keyof typeof TABLES, number>>;
  createOrg: (name: string) => Promise<string>;
}

const TABLES = {
  raw_events: schema.rawEvents,
  transactions: schema.transactions,
  observations: schema.observations,
  evidence: schema.evidence,
  parties: schema.parties,
  party_tax_ids: schema.partyTaxIds,
  identifiers: schema.identifiers,
  agents: schema.agents,
};

export async function freshDb(): Promise<TestDb> {
  const client = new PGlite();
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  return {
    db,
    async ingestAs(orgId, connector, input, options) {
      await client.exec("set role levyrail_app");
      try {
        return await ingest(db, orgId, connector, input, options);
      } finally {
        await client.exec("reset role");
      }
    },
    async counts() {
      const out = {} as Record<keyof typeof TABLES, number>;
      for (const name of Object.keys(TABLES) as (keyof typeof TABLES)[]) {
        const [row] = await db.select({ n: count() }).from(TABLES[name]);
        out[name] = row?.n ?? -1;
      }
      return out;
    },
    async createOrg(name) {
      const [row] = await db.insert(organizations).values({ name, kind: "seller" }).returning();
      if (row === undefined) throw new Error("no org");
      return row.id;
    },
  };
}

type Json = Record<string, unknown>;

export const batch = (...transactions: unknown[]): Json => ({
  schema: "levyrail.generic.v2",
  transactions,
});

/** A valid v2 sale; `over` replaces top-level fields (undefined removes one). */
export function sale(ref: string, over: Json = {}): Json {
  const base: Json = {
    external_ref: ref,
    occurred_at: "2027-03-04T10:15:00Z",
    kind: "sale",
    refund_of: null,
    amount: "0.020000",
    asset: "eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    supply_type: "electronic_service",
    buyer: {
      kind: "business",
      display_name: "Beispiel GmbH",
      country: "DE",
      tax_id: { jurisdiction: "DE", value: "DE123456789" },
      wallet: "eip155:8453:0x00000000000000000000000000000000000000AA",
    },
    agent: { external_ref: "agent-1", source: "other" },
    evidence: [{ kind: "ip_country", value: "DE", source: "seller_api" }],
    correlation_keys: { tx_hash: `0xhash-${ref}` },
  };
  const out: Json = { ...base, ...over };
  for (const [k, v] of Object.entries(over)) if (v === undefined) Reflect.deleteProperty(out, k);
  return out;
}
