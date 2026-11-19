import { readFileSync } from "node:fs";
import fc from "fast-check";
import { type Rational, equals, parseDecimal, rational, sum } from "@levyrail/money";
import type { RulePack } from "@levyrail/knowledge";
import { describe, expect, it } from "vitest";
import {
  OBLIGATION_RULES,
  classifyObligation,
  countableEntries,
  counterBasis,
  determineTax,
  forecastCrossing,
  totalOf,
} from "../src/index.js";
import { baseInput, businessCustomer } from "./fixtures/input.js";
import { fixturePack } from "./fixtures/packs.js";

/** PL seller, DE consumer, 0.02 EUR without VAT; fake packs (NOT LAW). */
const eurSale = (amount = 20_000n, patch: Parameters<typeof baseInput>[0] = {}) =>
  baseInput({
    ...patch,
    facts: {
      consideration: {
        amount_atomic: amount,
        asset_id: "eur",
        decimals: 6,
        is_fiat: true,
        fiat_currency: "EUR",
      },
      valuation: null,
      ...patch.facts,
    },
  });
const PL = fixturePack("PL");
const packs = { PL, DE: fixturePack("DE") };
const ex = (r: Rational, s: string) => equals(r, parseDecimal(s));

describe("countableEntries", () => {
  it("counts a cross-border B2C supply toward 59c and 24b, exclusive of VAT, in EUR", () => {
    const input = eurSale();
    const d = determineTax(input, packs);
    expect(d.status).toBe("calculated");
    const r = countableEntries(d, input.facts, PL);
    expect(r.status).toBe("ok");
    expect(r.entries.map((e) => [e.counter, e.direction, e.currency, e.year, e.rule_id])).toEqual([
      ["eu_59c_b2c_cross_border", "add", "EUR", 2026, "EU-OBL-59C-COUNT"],
      ["eu_24b_reduced_evidence", "add", "EUR", 2026, "EU-OBL-24B-COUNT"],
    ]);
    expect(r.entries.every((e) => ex(e.amount, "0.02"))).toBe(true);
  });

  it("counts a domestic B2C supply toward 24b only", () => {
    const input = eurSale(20_000n, {
      facts: {
        customer: {
          location_evidence: [
            { kind: "ip_country", country: "PL", source: "g" },
            { kind: "billing_country", country: "PL", source: "c" },
          ],
        },
      },
    });
    const r = countableEntries(determineTax(input, packs), input.facts, PL);
    expect(r.entries.map((e) => e.counter)).toEqual(["eu_24b_reduced_evidence"]);
    expect(r.excluded).toEqual([{ counter: "eu_59c_b2c_cross_border", reason: "domestic supply" }]);
  });

  it("does not count 59c for a seller established in more than one Member State", () => {
    const input = eurSale();
    const d = determineTax(input, packs);
    const facts = {
      ...input.facts,
      supplier: { ...input.facts.supplier, other_establishments: ["DE"] },
    };
    const r = countableEntries(d, facts, PL);
    expect(r.entries.map((e) => e.counter)).toEqual(["eu_24b_reduced_evidence"]);
  });

  it("never counts needs_review, unsupported or non-EU sellers", () => {
    const review = eurSale(20_000n, {
      facts: { supply: { ess_classification: { value: "unknown" } } },
    });
    const dr = determineTax(review, packs);
    expect(dr.status).toBe("needs_review");
    expect(countableEntries(dr, review.facts, PL)).toMatchObject({
      entries: [],
      excluded: [{ counter: "all", reason: "determination is needs_review" }],
    });
    const us = eurSale(20_000n, {
      facts: { supplier: { establishment_country: "US", vat_id: null } },
    });
    const du = determineTax(us, packs);
    expect(countableEntries(du, us.facts, PL).entries).toEqual([]);
  });

  it("property: a B2B supply is never counted", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 10n ** 15n }),
        fc.constantFrom("PL", "DE"),
        (amount, c) => {
          const input = eurSale(
            amount,
            businessCustomer(c, c === "PL" ? "PL5260250995" : "DE129274202"),
          );
          const d = determineTax(input, packs);
          const r = countableEntries(d, input.facts, PL);
          return r.entries.length === 0 && r.excluded[0]?.counter === "all";
        },
      ),
    );
  });

  it("property: a sale and its refunds in parts reverse to exactly zero", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 2n, max: 10n ** 12n }),
        fc.bigInt({ min: 1n, max: 10n ** 12n }),
        (amount, cut) => {
          const part = 1n + (cut % (amount - 1n));
          const input = eurSale(amount);
          const d = determineTax(input, packs);
          const pl = PL;
          const all = [
            ...countableEntries(d, input.facts, pl).entries,
            ...countableEntries(d, input.facts, pl, { kind: "refund", refunded_atomic: part })
              .entries,
            ...countableEntries(d, input.facts, pl, {
              kind: "refund",
              refunded_atomic: amount - part,
            }).entries,
          ];
          const reverses = all.filter((e) => e.direction === "reverse");
          return (
            reverses.every((e) => e.rule_id === OBLIGATION_RULES.REVERSE.rule_id) &&
            ["eu_59c_b2c_cross_border", "eu_24b_reduced_evidence"].every((c) =>
              equals(totalOf(all, c as never, "EUR", 2026), rational(0n)),
            )
          );
        },
      ),
    );
  });

  it("rejects a refund larger than the sale", () => {
    const input = eurSale();
    const d = determineTax(input, packs);
    expect(() =>
      countableEntries(d, input.facts, PL, { kind: "refund", refunded_atomic: 20_001n }),
    ).toThrow(/refunded_atomic/);
  });

  it("is deterministic", () => {
    const input = eurSale(123_456_789n);
    const d = determineTax(input, packs);
    expect(countableEntries(d, input.facts, PL)).toEqual(countableEntries(d, input.facts, PL));
  });
});

describe("counter currency: never a rate the engine picks", () => {
  const plnPack = fixturePack("PL", {
    "tax.currency": "PLN",
    "thresholds.small_seller_local": "42000",
  });
  const plnPacks = { PL: plnPack, DE: fixturePack("DE") };

  it("keeps 59c in PLN for a PL seller (art. 28k ust. 2 pkt 3), 24b needs the local equivalent", () => {
    const input = baseInput({
      facts: {
        consideration: {
          amount_atomic: 10_000n,
          asset_id: "pln",
          decimals: 2,
          is_fiat: true,
          fiat_currency: "PLN",
        },
        valuation: null,
        fx: [
          {
            from: "PLN",
            to: "EUR",
            rate: "1/4",
            source: "ECB",
            rate_date: "2026-11-17",
            selection: "last_published_before_anchor",
            anchor_date: "2026-11-18",
          },
        ],
      },
    });
    const d = determineTax(input, plnPacks);
    expect(d.status).toBe("calculated");
    const r = countableEntries(d, input.facts, plnPack);
    expect(r.status).toBe("needs_review");
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0]).toMatchObject({ counter: "eu_59c_b2c_cross_border", currency: "PLN" });
    expect(r.entries.map((e) => ex(e.amount, "100"))).toEqual([true]);
    expect(r.review_reasons).toEqual([
      "OBLIGATION_LOCAL_THRESHOLD_MISSING:PL.evidence.reduced_threshold_local",
    ]);
  });

  it("asks for review when the value exists in neither the counter currency nor the tax currency", () => {
    const input = baseInput(); // USDC valued in USD, place DE in EUR, no FX yet
    const d = determineTax(input, plnPacks);
    expect(d.status).toBe("calculated");
    const r = countableEntries(d, input.facts, plnPack);
    expect(r.status).toBe("needs_review");
    expect(r.review_reasons).toContain("OBLIGATION_CONVERSION_MISSING:USD->PLN");
  });

  it("reads the real Polish RulePack: 59c in PLN 42 000; 24b local equivalent missing", () => {
    const real = JSON.parse(
      readFileSync(
        new URL("../../../knowledge/rulepacks/PL/2026-11-19.1.json", import.meta.url),
        "utf8",
      ),
    ) as RulePack;
    const b = counterBasis("eu_59c_b2c_cross_border", real);
    expect("review" in b ? b : { currency: b.currency, ok: ex(b.threshold, "42000") }).toEqual({
      currency: "PLN",
      ok: true,
    });
    expect(counterBasis("eu_24b_reduced_evidence", real)).toEqual({
      review: "OBLIGATION_LOCAL_THRESHOLD_MISSING:PL.evidence.reduced_threshold_local",
    });
  });
});

describe("classifyObligation", () => {
  const t = { currency: "EUR", threshold: parseDecimal("10000") };
  const of = (cur: string, prev: string) =>
    classifyObligation(
      { currency: "EUR", current_year: parseDecimal(cur), preceding_year: parseDecimal(prev) },
      t,
    );
  it.each([
    ["0", "0", "below", null],
    ["7999.99", "0", "below", null],
    ["8000", "0", "approaching", null],
    ["10000", "10000", "approaching", null], // equal does not exceed
    ["10000.01", "0", "exceeded", "current_year"],
    ["0", "10000.01", "exceeded", "preceding_year"],
  ])("current %s, preceding %s → %s", (cur, prev, status, within) => {
    expect(of(cur, prev)).toMatchObject({
      status,
      exceeded_in: within,
      rule_id: "EU-OBL-CLASSIFY",
    });
  });
  it("needs review on a currency mismatch", () => {
    expect(
      classifyObligation(
        { currency: "PLN", current_year: rational(0n), preceding_year: rational(0n) },
        t,
      ),
    ).toMatchObject({ status: "needs_review", reason: "OBLIGATION_CURRENCY_MISMATCH:PLN/EUR" });
  });
  it("the supply that makes the total exceed is itself above the threshold", () => {
    const before = parseDecimal("9999.99");
    const thisSupply = parseDecimal("0.02");
    expect(of("9999.99", "0").status).toBe("approaching");
    expect(
      classifyObligation(
        { currency: "EUR", current_year: sum([before, thisSupply]), preceding_year: rational(0n) },
        t,
      ).status,
    ).toBe("exceeded");
  });
});

describe("forecastCrossing", () => {
  const t = { currency: "EUR", threshold: parseDecimal("10000") };
  it("projects the average daily pace since 1 January (worked by hand)", () => {
    // 3 000 by 31 March (90 days) → 100/3 a day; above 10 000 after 301 days → 28 October.
    const h = [
      { day: "2026-01-15", amount: parseDecimal("1000") },
      { day: "2026-03-31", amount: parseDecimal("2000") },
      { day: "2025-12-31", amount: parseDecimal("99999") }, // other year: ignored
      { day: "2026-04-01", amount: parseDecimal("99999") }, // after asOf: ignored
    ];
    expect(forecastCrossing(h, t, "2026-03-31")).toBe("2026-10-28");
  });
  it("null when not before year end, nothing counted, or already exceeded", () => {
    expect(
      forecastCrossing([{ day: "2026-06-30", amount: parseDecimal("100") }], t, "2026-06-30"),
    ).toBeNull();
    expect(forecastCrossing([], t, "2026-06-30")).toBeNull();
    expect(
      forecastCrossing([{ day: "2026-02-01", amount: parseDecimal("10000.01") }], t, "2026-02-01"),
    ).toBeNull();
  });
  it("property: deterministic, and the day is after asOf within the year", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 9_999 }),
        fc.integer({ min: 1, max: 364 }),
        (amount, n) => {
          const asOf = new Date(Date.UTC(2026, 0, 1) + (n - 1) * 86_400_000)
            .toISOString()
            .slice(0, 10);
          const h = [{ day: asOf, amount: rational(BigInt(amount)) }];
          const a = forecastCrossing(h, t, asOf);
          return (
            a === forecastCrossing(h, t, asOf) && (a === null || (a > asOf && a <= "2026-12-31"))
          );
        },
      ),
    );
  });
});
