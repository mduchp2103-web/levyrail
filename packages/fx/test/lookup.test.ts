import type { Db } from "@levyrail/db";
import { div, equals, mul, rational } from "@levyrail/money";
import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type FxRate,
  NoRateError,
  crossRate,
  getLatestRateOnOrBefore,
  getRate,
  invert,
  parseEcbCsv,
  parseNbpXml,
  storeRates,
} from "../src/index.js";
import { ECB_CSV, NBP_XML } from "./fixtures.js";
import { freshDb } from "./pglite.js";

let db: Db;
beforeAll(async () => {
  ({ db } = await freshDb());
  await storeRates(db, [...parseEcbCsv(ECB_CSV), ...parseNbpXml(NBP_XML)], () => undefined);
});

const SATURDAY = "2026-11-07";
const FRIDAY = "2026-11-06";
const eurUsd = { source: "ECB", base: "EUR", quote: "USD" } as const;

describe("getRate", () => {
  it("returns the exact published rate with its evidence", async () => {
    const r = await getRate(db, { source: "NBP", base: "EUR", quote: "PLN", date: "2026-11-05" });
    expect(r).toEqual({
      base: "EUR",
      quote: "PLN",
      rateDate: "2026-11-05",
      rate: rational(43916n, 10000n),
      derived: false,
      derivation: {
        kind: "published",
        source: "NBP",
        published: "4.3916",
        sourceRef: "216/A/NBP/2026",
      },
    });
  });

  it("throws NoRateError on a Saturday and never falls back", async () => {
    await expect(getRate(db, { ...eurUsd, date: SATURDAY })).rejects.toBeInstanceOf(NoRateError);
    await expect(
      getRate(db, { source: "NBP", base: "USD", quote: "PLN", date: "2026-11-11" }),
    ).rejects.toThrow(/No NBP rate USD\/PLN published for 2026-11-11/);
  });

  it("rejects an invalid date", async () => {
    await expect(getRate(db, { ...eurUsd, date: "2026-02-30" })).rejects.toThrow(RangeError);
  });
});

describe("getLatestRateOnOrBefore", () => {
  it("on a Saturday returns Friday and says so", async () => {
    const { rate, rateDate } = await getLatestRateOnOrBefore(db, {
      ...eurUsd,
      date: SATURDAY,
      maxDaysBack: 3,
    });
    expect(rateDate).toBe(FRIDAY);
    expect(rate.rateDate).toBe(FRIDAY);
    expect(rate.derivation).toMatchObject({ published: "1.1165" });
  });

  it("returns the same day when it was published", async () => {
    const got = await getLatestRateOnOrBefore(db, { ...eurUsd, date: FRIDAY, maxDaysBack: 0 });
    expect(got.rateDate).toBe(FRIDAY);
  });

  it("skips a Polish holiday for NBP", async () => {
    const got = await getLatestRateOnOrBefore(db, {
      source: "NBP",
      base: "USD",
      quote: "PLN",
      date: "2026-11-11",
      maxDaysBack: 1,
    });
    expect(got.rateDate).toBe("2026-11-10");
    expect(got.rate.derivation).toMatchObject({ sourceRef: "219/A/NBP/2026" });
  });

  it("throws beyond maxDaysBack", async () => {
    // Sunday: Friday is two days back.
    const q = { ...eurUsd, date: "2026-11-08" };
    await expect(getLatestRateOnOrBefore(db, { ...q, maxDaysBack: 1 })).rejects.toThrow(
      NoRateError,
    );
    expect((await getLatestRateOnOrBefore(db, { ...q, maxDaysBack: 2 })).rateDate).toBe(FRIDAY);
    await expect(getLatestRateOnOrBefore(db, { ...q, maxDaysBack: -1 })).rejects.toThrow(
      RangeError,
    );
    await expect(getLatestRateOnOrBefore(db, { ...q, maxDaysBack: 1.5 })).rejects.toThrow(
      RangeError,
    );
  });
});

describe("invert and crossRate", () => {
  const published = (base: string, quote: string, num: bigint, den: bigint): FxRate => ({
    base,
    quote,
    rateDate: "2026-11-05",
    rate: rational(num, den),
    derived: false,
    derivation: { kind: "published", source: "ECB", published: "x", sourceRef: null },
  });

  it("invert is exact and marked as derived; invert(invert(r)) = r", async () => {
    const r = await getRate(db, { ...eurUsd, date: "2026-11-05" });
    const inv = invert(r);
    expect(inv).toMatchObject({ base: "USD", quote: "EUR", derived: true });
    expect(inv.rate).toEqual(rational(10000n, 11224n));
    const back = invert(inv);
    expect([back.base, back.quote, back.rateDate]).toEqual([r.base, r.quote, r.rateDate]);
    expect(equals(back.rate, r.rate)).toBe(true);
  });

  it("invert(invert(r)) = r for any positive rate", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1n }), fc.bigInt({ min: 1n }), (num, den) => {
        const r = published("EUR", "USD", num, den);
        expect(invert(invert(r)).rate).toEqual(r.rate);
      }),
    );
  });

  it("USD->PLN via EUR matches the hand calculation and keeps both legs", async () => {
    const date = "2026-11-05";
    const eurUsdRate = await getRate(db, { ...eurUsd, date }); // 1 EUR = 1.1224 USD
    const eurPln = await getRate(db, { source: "ECB", base: "EUR", quote: "PLN", date }); // 4.389
    const usdPln = crossRate(invert(eurUsdRate), eurPln);
    // By hand: 1 USD = 4.389 / 1.1224 PLN = (4389/1000) * (10000/11224) = 43890/11224.
    expect(usdPln.rate).toEqual(rational(43890n, 11224n));
    expect(usdPln.rate).toEqual(rational(21945n, 5612n));
    expect(equals(usdPln.rate, div(rational(4389n, 1000n), rational(11224n, 10000n)))).toBe(true);
    expect(usdPln).toMatchObject({ base: "USD", quote: "PLN", rateDate: date, derived: true });
    expect(usdPln.derivation).toEqual({
      kind: "cross",
      via: "EUR",
      legs: [invert(eurUsdRate), eurPln],
    });
  });

  it("refuses legs that do not chain, cancel out, or come from different days", () => {
    const a = published("USD", "EUR", 1n, 1n);
    const b = published("EUR", "PLN", 43n, 10n);
    expect(crossRate(a, b).rate).toEqual(mul(a.rate, b.rate));
    expect(() => crossRate(b, a)).toThrow(/do not chain/);
    expect(() => crossRate(a, invert(a))).toThrow(/not a cross/);
    expect(() => crossRate(a, { ...b, rateDate: "2026-11-06" })).toThrow(/different days/);
  });
});
