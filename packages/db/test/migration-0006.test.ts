// Migration 0006 on a database that already holds data (brief 11, PR B).
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { describe, expect, it } from "vitest";

/** Drizzle wraps the Postgres error; its message is in the cause chain. */
async function failure(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    const out: string[] = [];
    for (let e: unknown = err; e instanceof Error; e = e.cause) out.push(e.message);
    return out.join(" <- ");
  }
  return "succeeded";
}
import { MIGRATIONS_FOLDER } from "../src/index.js";
import * as schema from "../src/schema.js";

/** A copy of the migrations folder that stops before `tag`. */
function migrationsBefore(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), "mig-"));
  cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
  const file = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(file, "utf8")) as { entries: { tag: string }[] };
  const i = journal.entries.findIndex((e) => e.tag === tag);
  journal.entries = journal.entries.slice(0, i);
  writeFileSync(file, JSON.stringify(journal));
  return dir;
}

const ORG = "01000000-0000-7000-8000-000000000001";
const PARTY = "01000000-0000-7000-8000-000000000002";

async function oldDatabase(
  rows: { rail: string; code: string; decimals: number; network?: string }[],
) {
  const client = new PGlite();
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: migrationsBefore("0006_asset_ids_wallets_per_org") });
  await client.query(`insert into organizations (id, name, kind) values ($1, 'A', 'seller')`, [
    ORG,
  ]);
  await client.query(`insert into parties (id, org_id, kind) values ($1, $2, 'consumer')`, [
    PARTY,
    ORG,
  ]);
  for (const [i, r] of rows.entries()) {
    const id = `02000000-0000-7000-8000-${String(i).padStart(12, "0")}`;
    await client.query(
      `insert into transactions (id, org_id, rail, external_ref, occurred_at, amount_minor, asset_code, asset_decimals, kind)
       values ($1, $2, $3, $4, now(), 1, $5, $6, 'sale')`,
      [id, ORG, r.rail, `ref-${String(i)}`, r.code, r.decimals],
    );
    if (r.network !== undefined) {
      const raw = `03000000-0000-7000-8000-${String(i).padStart(12, "0")}`;
      await client.query(
        `insert into raw_events (id, org_id, rail, source_ref, payload, payload_hash) values ($1, $2, $3, $4, '{}', $5)`,
        [raw, ORG, r.rail, `src-${String(i)}`, "a".repeat(64)],
      );
      await client.query(
        `insert into observations (id, transaction_id, raw_event_id, source, correlation_keys, observed_at)
         values ($1, $2, $3, 'middleware', $4, now())`,
        [
          `04000000-0000-7000-8000-${String(i).padStart(12, "0")}`,
          id,
          raw,
          JSON.stringify({ network: r.network }),
        ],
      );
    }
  }
  return { client, db };
}

describe("migration 0006 on existing data", () => {
  it("maps fiat codes and x402 tokens by their network", async () => {
    const { client, db } = await oldDatabase([
      { rail: "card", code: "EUR", decimals: 2 },
      { rail: "x402", code: "USDC", decimals: 6, network: "eip155:8453" },
      {
        rail: "x402",
        code: "EURC",
        decimals: 6,
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      },
    ]);
    await client.query(
      `insert into identifiers (id, party_id, kind, namespace, value)
       values ('05000000-0000-7000-8000-000000000001', $1, 'wallet', 'eip155:8453', '0x00000000000000000000000000000000000000aa')`,
      [PARTY],
    );
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
    const tx = await client.query<{ asset_id: string; asset_registry_version: string }>(
      "select asset_id, asset_registry_version from transactions order by external_ref",
    );
    expect(tx.rows).toEqual([
      { asset_id: "swift:0/iso4217:EUR", asset_registry_version: "2026-11-18.1" },
      {
        asset_id: "eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
        asset_registry_version: "2026-11-18.1",
      },
      {
        asset_id:
          "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr",
        asset_registry_version: "2026-11-18.1",
      },
    ]);
    const ids = await client.query<{ org_id: string }>("select org_id from identifiers");
    expect(ids.rows).toEqual([{ org_id: ORG }]);
  });

  it("stops with a clear error instead of guessing a token's network", async () => {
    const { db } = await oldDatabase([{ rail: "generic", code: "USDC", decimals: 6 }]);
    expect(await failure(migrate(db, { migrationsFolder: MIGRATIONS_FOLDER }))).toMatch(
      /cannot map asset_code to a CAIP-19 asset_id without guessing: USDC\/6 on rail generic \(1 rows\)/,
    );
  });

  it("stops on a wallet whose namespace is not a CAIP-2 chain", async () => {
    const { client, db } = await oldDatabase([]);
    await client.query(
      `insert into identifiers (id, party_id, kind, namespace, value)
       values ('05000000-0000-7000-8000-000000000002', $1, 'wallet', 'base', '0x00000000000000000000000000000000000000aa')`,
      [PARTY],
    );
    expect(await failure(migrate(db, { migrationsFolder: MIGRATIONS_FOLDER }))).toMatch(
      /not canonical CAIP-10.*base:0x0+aa/,
    );
  });
});
