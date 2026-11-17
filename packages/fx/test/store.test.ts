import type { PGlite } from "@electric-sql/pglite";
import type { Db } from "@levyrail/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type PublishedRate, parseEcbCsv, parseNbpXml, storeRates } from "../src/index.js";
import { ECB_CSV, NBP_XML, PL_HOLIDAY, WEEKEND } from "./fixtures.js";
import { freshDb } from "./pglite.js";

let client: PGlite;
let db: Db;
const ecb = parseEcbCsv(ECB_CSV);
const nbp = parseNbpXml(NBP_XML);
const quiet = () => undefined;

beforeEach(async () => {
  ({ client, db } = await freshDb());
});

interface StoredRow {
  source: string;
  base: string;
  quote: string;
  rate_date: string;
  rate_num: string;
  rate_den: string;
  source_ref: string | null;
}

async function allRows(): Promise<StoredRow[]> {
  const res = await client.query<StoredRow>(
    `select source, base, quote, to_char(rate_date, 'YYYY-MM-DD') as rate_date,
            rate_num::text, rate_den::text, source_ref from fx_rates`,
  );
  return res.rows;
}

const key = (r: { source: string; base: string; quote: string }, d: string) =>
  `${r.source} ${r.base}/${r.quote} ${d}`;

describe("storeRates", () => {
  it("stores ECB and NBP fixtures digit for digit", async () => {
    expect(await storeRates(db, [...ecb, ...nbp], quiet)).toEqual({
      inserted: ecb.length + nbp.length,
      duplicates: 0,
      conflicts: [],
    });
    const rows = new Map((await allRows()).map((r) => [key(r, r.rate_date), r]));
    expect(rows.size).toBe(ecb.length + nbp.length);
    for (const r of [...ecb, ...nbp]) {
      const row = rows.get(key(r, r.rateDate));
      const [int = "", frac = ""] = r.published.split(".");
      // Numerator is the published digits, denominator 10^(published decimals).
      expect(row?.rate_num).toBe(BigInt(int + frac).toString());
      expect(row?.rate_den).toBe((10n ** BigInt(frac.length)).toString());
      expect(row?.source_ref).toBe(r.sourceRef);
    }
  });

  it("never has a row for a day the source did not publish", async () => {
    await storeRates(db, [...ecb, ...nbp], quiet);
    const rows = await allRows();
    for (const d of WEEKEND) expect(rows.filter((r) => r.rate_date === d)).toEqual([]);
    expect(rows.filter((r) => r.source === "NBP" && r.rate_date === PL_HOLIDAY)).toEqual([]);
  });

  it("skips an identical re-run without error", async () => {
    await storeRates(db, nbp, quiet);
    const warn = vi.fn();
    expect(await storeRates(db, nbp, warn)).toEqual({
      inserted: 0,
      duplicates: nbp.length,
      conflicts: [],
    });
    expect(warn).not.toHaveBeenCalled();
    expect(await allRows()).toHaveLength(nbp.length);
  });

  it("treats the same value with other trailing zeros as a duplicate", async () => {
    const r: PublishedRate = {
      source: "ECB",
      base: "EUR",
      quote: "PLN",
      rateDate: "2026-11-06",
      published: "4.3925",
      sourceRef: null,
    };
    await storeRates(db, [r], quiet);
    expect(await storeRates(db, [{ ...r, published: "4.39250" }], quiet)).toMatchObject({
      duplicates: 1,
    });
  });

  it("never overwrites: a different value for the same key is a conflict", async () => {
    await storeRates(db, nbp, quiet);
    const original = nbp.find((r) => r.base === "EUR" && r.rateDate === "2026-11-05");
    if (original === undefined) throw new Error("fixture lacks EUR 2026-11-05");
    const changed = { ...original, published: "4.4000" };
    const warn = vi.fn();
    const summary = await storeRates(db, [changed], warn);
    expect(summary.inserted).toBe(0);
    expect(summary.duplicates).toBe(0);
    expect(summary.conflicts).toEqual([
      { rate: changed, stored: original.published, storedRef: "216/A/NBP/2026" },
    ]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^CONFLICT NBP EUR\/PLN 2026-11-05/));
    const row = (await allRows()).find((r) => r.base === "EUR" && r.rate_date === "2026-11-05");
    expect([row?.rate_num, row?.rate_den]).toEqual(["43916", "10000"]);
  });
});
