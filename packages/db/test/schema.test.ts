import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type Db,
  MIGRATIONS_FOLDER,
  fxRates,
  jurisdictions,
  ledgerEntries,
  numericToBigint,
  organizations,
  rawEvents,
  transactions,
  uuidv7,
} from "../src/index.js";
import * as schema from "../src/schema.js";
import { first, freshPglite, sha } from "./pglite.js";

let client: PGlite;
let db: Db;
let orgId: string;

beforeAll(async () => {
  ({ client, db } = await freshPglite());
  const [org] = await db
    .insert(organizations)
    .values({ kind: "seller", name: "Seller A" })
    .returning();
  orgId = first([org]).id;
});

const tx = (externalRef: string, amountMinor: bigint) => ({
  orgId,
  rail: "x402" as const,
  externalRef,
  occurredAt: new Date("2026-11-17T10:00:00Z"),
  amountMinor,
  assetId: "eip155:8453/slip44:60",
  assetRegistryVersion: "2026-11-18.1",
  assetDecimals: 18,
  kind: "sale" as const,
});

describe("migrations", () => {
  it("run on an empty database and again without error", async () => {
    const c = new PGlite();
    const d = drizzle(c, { schema });
    await migrate(d, { migrationsFolder: MIGRATIONS_FOLDER });
    await migrate(d, { migrationsFolder: MIGRATIONS_FOLDER });
    const r = await c.query<{ n: number }>("select count(*)::int as n from jurisdictions");
    expect(r.rows[0]?.n).toBe(38);
  });
});

describe("money columns", () => {
  it.each([
    ["10^30", 10n ** 30n],
    ["negative", -123456789012345678901234567890n],
    ["1000 ETH in wei", 1000n * 10n ** 18n],
    ["zero", 0n],
  ])("round-trips %s exactly through the custom Drizzle type", async (label, value) => {
    const row = first(
      await db
        .insert(transactions)
        .values(tx(`rt-${label}`, value))
        .returning(),
    );
    expect(row.amountMinor).toBe(value);
    const [back] = await db.select().from(transactions).where(eq(transactions.id, row.id));
    expect(back?.amountMinor).toBe(value);
    const raw = await client.query<{ s: string }>(
      "select amount_minor::text as s from transactions where id = $1",
      [row.id],
    );
    expect(raw.rows[0]?.s).toBe(value.toString());
  });

  it("numericToBigint accepts integer text only", () => {
    expect(numericToBigint("-42")).toBe(-42n);
    expect(numericToBigint("5.000")).toBe(5n);
    expect(() => numericToBigint("1.5")).toThrow(RangeError);
    expect(() => numericToBigint("1e3")).toThrow(RangeError);
  });
});

describe("constraints", () => {
  it("rejects a non-integer money value", async () => {
    await expect(
      client.query(
        `insert into transactions (id, org_id, rail, external_ref, occurred_at, amount_minor, asset_id, asset_registry_version, asset_decimals, kind)
         values ($1, $2, 'x402', 'frac', now(), 1.5, 'swift:0/iso4217:EUR', '2026-11-18.1', 2, 'sale')`,
        [uuidv7(), orgId],
      ),
    ).rejects.toThrow(/transactions_amount_minor_integer/);
  });

  it("rejects a zero denominator", async () => {
    await expect(
      db.insert(fxRates).values({
        source: "ECB",
        base: "EUR",
        quote: "PLN",
        rateDate: "2026-11-17",
        rateNum: 1n,
        rateDen: 0n,
      }),
    ).rejects.toThrow();
    await expect(
      client.query(
        `insert into fx_rates (id, source, base, quote, rate_date, rate_num, rate_den)
                    values ($1, 'ECB', 'EUR', 'PLN', '2026-11-17', 1, 0)`,
        [uuidv7()],
      ),
    ).rejects.toThrow(/fx_rates_rate_den_positive/);
    await expect(
      client.query(
        `insert into ledger_entries (id, org_id, seq, entry_kind, account, amount_num, amount_den, currency, prev_hash, hash)
                    values ($1, $2, 1, 'k', 'a', 1, 0, 'EUR', $3, $3)`,
        [uuidv7(), orgId, sha("0")],
      ),
    ).rejects.toThrow(/ledger_entries_amount_den_positive/);
  });

  it("rejects a non-integer denominator", async () => {
    await expect(
      client.query(
        `insert into fx_rates (id, source, base, quote, rate_date, rate_num, rate_den)
                    values ($1, 'ECB', 'EUR', 'CZK', '2026-11-17', 1, 2.5)`,
        [uuidv7()],
      ),
    ).rejects.toThrow(/fx_rates_rate_den_integer/);
  });

  it("stores an exact fx rate", async () => {
    const [r] = await db
      .insert(fxRates)
      .values({
        source: "NBP",
        base: "EUR",
        quote: "PLN",
        rateDate: "2026-11-16",
        rateNum: 42371n,
        rateDen: 10000n,
      })
      .returning();
    expect([r?.rateNum, r?.rateDen]).toEqual([42371n, 10000n]);
  });
});

describe("deduplication", () => {
  it("rejects a duplicate raw event (rail, source_ref, payload_hash)", async () => {
    const ev = {
      orgId,
      rail: "stripe" as const,
      sourceRef: "evt_1",
      payload: { a: 1 },
      payloadHash: sha("a"),
    };
    await db.insert(rawEvents).values(ev);
    await expect(db.insert(rawEvents).values(ev)).rejects.toThrow();
    // a different payload for the same source_ref is a new event
    await db.insert(rawEvents).values({ ...ev, payloadHash: sha("b") });
  });

  it("rejects a duplicate transaction (org_id, rail, external_ref)", async () => {
    await db.insert(transactions).values(tx("dup-1", 1n));
    await expect(db.insert(transactions).values(tx("dup-1", 2n))).rejects.toThrow();
  });

  it("generates UUID v7 primary keys", async () => {
    const [row] = await db.select({ id: organizations.id }).from(organizations).limit(1);
    expect(row?.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
});

describe("seed", () => {
  it("has 38 country-level jurisdictions, 27 in the EU", async () => {
    const all = await db.select().from(jurisdictions);
    expect(all).toHaveLength(38);
    expect(all.filter((j) => j.isEu)).toHaveLength(27);
    expect(all.every((j) => j.level === "country" && j.parentCode === null)).toBe(true);
    const byCode = new Map(all.map((j) => [j.code, j]));
    expect(byCode.get("PL")).toMatchObject({ currency: "PLN", taxType: "vat", isEu: true });
    expect(byCode.get("DE")).toMatchObject({ currency: "EUR", isEu: true });
    expect(byCode.get("JP")).toMatchObject({ taxType: "consumption_tax", isEu: false });
    expect(byCode.get("US")).toMatchObject({ currency: "USD", taxType: "sales_tax", isEu: false });
    const r = await client.query<{ n: number }>(
      "select count(*)::int as n from jurisdictions where currency = 'EUR'",
    );
    expect(r.rows[0]?.n).toBe(21);
  });
});

describe("ledger table", () => {
  it("stores huge rational amounts", async () => {
    const [row] = await db
      .insert(ledgerEntries)
      .values({
        orgId,
        seq: 1n,
        entryKind: "test",
        account: "a",
        amountNum: -(10n ** 30n),
        amountDen: 3n,
        currency: "ETH",
        prevHash: sha("0"),
        hash: sha("f"),
      })
      .returning();
    expect([row?.amountNum, row?.amountDen, row?.seq]).toEqual([-(10n ** 30n), 3n, 1n]);
  });
});
