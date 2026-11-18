import { readFileSync } from "node:fs";
import { type Rational, add, equals, isZero, mul, parseDecimal, rational } from "@levyrail/money";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ALL_PROCEDURE_STEPS,
  ENGINE_VERSION,
  type EngineInput,
  codeInfo,
  determineTax,
  parseEngineInput,
  renderCodesMd,
} from "../src/index.js";
import { NEEDS_REVIEW, fixturePack, packsFor } from "./fixtures/packs.js";
import { TAX_POINT, baseInput, businessCustomer } from "./fixtures/input.js";

const r = (s: string): Rational => parseDecimal(s);
const packs = {
  ...packsFor("PL", "FR", "GR"),
  DE: fixturePack("DE", { "tax.electronic_services_rate": "0.23" }),
};
const run = (
  input: EngineInput = baseInput(),
  p: Record<string, ReturnType<typeof fixturePack>> = packs,
) => determineTax(input, p);

/** A consumer in PL buying from a PL seller: the PL pack (PLN, NBP, previous business day). */
const plPack = (o: Record<string, unknown> = {}) =>
  fixturePack("PL", {
    "tax.currency": "PLN",
    "tax.electronic_services_rate": "0.23",
    "fx.invoice.source": "NBP",
    "fx.invoice.ecb_alternative_allowed": true,
    ...o,
  });
const domesticPl = (patch: Parameters<typeof baseInput>[0] = {}) =>
  baseInput({
    ...patch,
    facts: {
      ...patch.facts,
      customer: {
        location_evidence: [
          { kind: "ip_country", country: "PL", source: "t" },
          { kind: "billing_country", country: "PL", source: "t" },
        ],
      },
    },
  });
const nbp = (o: Record<string, string> = {}) => ({
  from: "USD",
  to: "PLN",
  rate: "3.9101",
  source: "NBP",
  rate_date: "2026-11-17",
  selection: "last_published_before_anchor" as const,
  anchor_date: "2026-11-18",
  ...o,
});

describe("arithmetic (exact, no rounding)", () => {
  it("V2.1 appendix D: net 20 000 atomic USDC at 23% -> tax 4 600 atomic", () => {
    const d = run();
    expect(d.status).toBe("calculated");
    expect(d.rate).toEqual(r("0.23"));
    expect(d.payment_side).toMatchObject({
      asset_id: "usdc-base",
      amount_atomic: 20_000n,
      decimals: 6,
    });
    expect(d.payment_side?.net).toEqual(rational(20_000n, 1_000_000n));
    expect(d.payment_side?.tax).toEqual(rational(4_600n, 1_000_000n));
  });

  it("tax-inclusive 1 USDC at 23%: net 100/123, tax 23/123, exactly", () => {
    const d = run(
      baseInput({
        facts: {
          supply: { price_includes_tax: true },
          consideration: { amount_atomic: 1_000_000n },
        },
      }),
    );
    expect(d.payment_side?.net).toEqual(rational(100n, 123n));
    expect(d.payment_side?.tax).toEqual(rational(23n, 123n));
    expect(add(d.payment_side?.net ?? r("0"), d.payment_side?.tax ?? r("0"))).toEqual(r("1"));
  });

  it("reverse charge: tax 0, net = price, category AE / VATEX-EU-AE", () => {
    const d = run(baseInput(businessCustomer()));
    expect(d).toMatchObject({
      status: "calculated",
      mechanism: "reverse_charge",
      vat_category: "AE",
      exemption_reason_code: "VATEX-EU-AE",
    });
    expect(d.payment_side?.tax).toEqual(r("0"));
    expect(d.payment_side?.net).toEqual(rational(20_000n, 1_000_000n));
    const inclusive = run(
      baseInput({
        ...businessCustomer(),
        facts: { ...businessCustomer().facts, supply: { price_includes_tax: true } },
      }),
    );
    expect(inclusive.payment_side?.tax).toEqual(r("0"));
    expect(inclusive.explanation_codes).toContain("PRICE_TAX_INCLUSIVE_UNDER_REVERSE_CHARGE");
  });

  it("standard and reduced rates are category S; the reduced rate is mechanism 'reduced' (as in contracts)", () => {
    expect(run()).toMatchObject({
      mechanism: "standard",
      vat_category: "S",
      exemption_reason_code: null,
    });
    expect(run(baseInput({ facts: { supply: { supply_type: "e_book" } } }))).toMatchObject({
      mechanism: "reduced",
      vat_category: "S",
    });
  });
});

describe("rates", () => {
  it.each([
    ["e_book", "0.05", "RATE_DIGITAL_REDUCED"],
    ["audiobook", "0.05", "RATE_DIGITAL_REDUCED"],
    ["e_newspaper", "0.23", "RATE_ELECTRONIC_SERVICES"],
    ["saas", "0.23", "RATE_ELECTRONIC_SERVICES"],
  ])("%s -> %s", (type, rate, codeName) => {
    const d = run(baseInput({ facts: { supply: { supply_type: type } } }));
    expect(d.rate).toEqual(r(rate));
    expect(d.explanation_codes).toContain(codeName);
  });

  it("a missing rate is needs_review, never the standard rate", () => {
    const p = {
      ...packs,
      DE: fixturePack("DE", {
        "tax.electronic_services_rate": NEEDS_REVIEW,
        "tax.standard_rate": "0.19",
      }),
    };
    const d = run(baseInput(), p);
    expect(d).toMatchObject({
      status: "needs_review",
      review_reasons: ["RULE_VALUE_NEEDS_REVIEW:DE.tax.electronic_services_rate"],
      rate: null,
    });
  });

  it("a rate that is not between 0 and 1 is needs_review", () => {
    expect(
      run(baseInput(), {
        ...packs,
        DE: fixturePack("DE", { "tax.electronic_services_rate": "23" }),
      }).review_reasons,
    ).toEqual(["RATE_INVALID"]);
  });
});

describe("exchange rates (audit P1-01, fixture packs)", () => {
  const p = (o: Record<string, unknown> = {}) => ({ ...packs, PL: plPack(o) });

  it("default: NBP of the last business day before the tax point", () => {
    const d = run(domesticPl({ facts: { fx: [nbp()] } }), p());
    expect(d.status).toBe("calculated");
    expect(d.tax_side).toMatchObject({
      valuation_currency: "USD",
      tax_currency: "PLN",
      fx: { source: "NBP", rate_date: "2026-11-17", method: "default" },
    });
    expect(d.tax_side?.tax_amount_tax_currency).toEqual(
      mul(rational(4_600n, 1_000_000n), r("3.9101")),
    );
  });

  it("after a holiday the last published rate is several days back: still valid", () => {
    expect(run(domesticPl({ facts: { fx: [nbp({ rate_date: "2026-11-13" })] } }), p()).status).toBe(
      "calculated",
    );
  });

  it("a rate of the tax point day itself breaks the previous-business-day rule", () => {
    expect(
      run(domesticPl({ facts: { fx: [nbp({ rate_date: "2026-11-18" })] } }), p()).review_reasons,
    ).toEqual(["FX_DATE_MISMATCH"]);
    expect(
      run(
        domesticPl({
          facts: { fx: [nbp({ anchor_date: "2026-11-17", rate_date: "2026-11-16" })] },
        }),
        p(),
      ).review_reasons,
    ).toEqual(["FX_DATE_MISMATCH"]);
  });

  it("a pack with tax_point_day wants the rate of that day", () => {
    const tp = p({ "fx.invoice.date_rule": "tax_point_day" });
    expect(run(domesticPl({ facts: { fx: [nbp({ rate_date: "2026-11-18" })] } }), tp).status).toBe(
      "calculated",
    );
    expect(run(domesticPl({ facts: { fx: [nbp()] } }), tp).review_reasons).toEqual([
      "FX_DATE_MISMATCH",
    ]);
  });

  it("ECB elected and allowed: only an ECB rate is accepted", () => {
    const elected = {
      fx_policy: { method: "ecb_elected" as const, elected_from: "2026-01-01T00:00:00Z" },
    };
    expect(
      run(domesticPl({ facts: { ...elected, fx: [nbp({ source: "ECB" })] } }), p()).tax_side?.fx,
    ).toMatchObject({ source: "ECB", method: "ecb_elected" });
    expect(run(domesticPl({ facts: { ...elected, fx: [nbp()] } }), p()).review_reasons).toEqual([
      "FX_SOURCE_MISMATCH",
    ]);
  });

  it("ECB elected but not allowed by the pack, or elected after the tax point: needs_review", () => {
    const elected = {
      fx_policy: { method: "ecb_elected" as const, elected_from: "2026-01-01T00:00:00Z" },
    };
    expect(
      run(
        domesticPl({ facts: { ...elected, fx: [nbp({ source: "ECB" })] } }),
        p({ "fx.invoice.ecb_alternative_allowed": false }),
      ).review_reasons,
    ).toEqual(["FX_ECB_ELECTION_NOT_ALLOWED"]);
    const late = {
      fx_policy: { method: "ecb_elected" as const, elected_from: "2026-12-01T00:00:00Z" },
    };
    expect(
      run(domesticPl({ facts: { ...late, fx: [nbp({ source: "ECB" })] } }), p()).review_reasons,
    ).toEqual(["FX_ECB_ELECTION_NOT_IN_FORCE"]);
  });

  it("no rate given: still calculated, FX_PENDING, tax-currency amounts pending", () => {
    const d = run(domesticPl(), p());
    expect(d.status).toBe("calculated");
    expect(d.explanation_codes).toContain("FX_PENDING");
    expect(d.tax_side).toMatchObject({
      tax_currency: "PLN",
      taxable_base_tax_currency: null,
      tax_amount_tax_currency: null,
      fx: null,
    });
  });

  it("invoice before the tax point, or the income-tax method: needs_review (no rule pack field yet)", () => {
    expect(
      run(domesticPl({ facts: { invoice_date: "2026-11-10", fx: [nbp()] } }), p()).review_reasons,
    ).toEqual(["FX_INVOICE_BEFORE_TAX_POINT_RULE_MISSING"]);
    expect(
      run(
        domesticPl({
          facts: {
            fx_policy: { method: "income_tax_method", elected_from: "2026-01-01T00:00:00Z" },
          },
        }),
        p(),
      ).review_reasons,
    ).toEqual(["FX_INCOME_TAX_METHOD_NOT_SUPPORTED"]);
  });

  it("no rate for the pair, or a source the engine does not apply: needs_review", () => {
    expect(run(domesticPl({ facts: { fx: [nbp({ from: "EUR" })] } }), p()).review_reasons).toEqual([
      "FX_PAIR_MISSING",
    ]);
    expect(
      run(
        domesticPl({ facts: { fx: [nbp()] } }),
        p({ "fx.invoice.source": "national_central_bank" }),
      ).review_reasons,
    ).toEqual(["FX_SOURCE_NOT_SUPPORTED"]);
    expect(
      run(domesticPl({ facts: { fx: [nbp()] } }), p({ "fx.invoice.date_rule": "other" }))
        .review_reasons,
    ).toEqual(["FX_DATE_RULE_NOT_SUPPORTED"]);
  });

  it("valuation already in the tax currency: no exchange rate needed", () => {
    const d = run(baseInput({ facts: { valuation: { fiat: "EUR" } } }));
    expect(d.explanation_codes).toContain("FX_NOT_NEEDED");
    expect(d.tax_side?.tax_amount_tax_currency).toEqual(d.tax_side?.tax_amount);
  });
});

describe("quote vs final (audit P0-05)", () => {
  const quoteTime = "2026-11-18T09:55:00Z";
  const facts = (basis: "quote" | "final") =>
    baseInput({
      basis,
      facts: {
        valuation:
          basis === "quote"
            ? { rate: "0.9997", as_of: quoteTime }
            : { rate: "0.9998", as_of: TAX_POINT },
      },
    });

  it("quote values provisionally, final at the tax point: two different, reproducible results", () => {
    const quote = run(facts("quote"));
    const final = run(facts("final"));
    expect(quote).toMatchObject({ status: "calculated", basis: "quote" });
    expect(quote.explanation_codes).toContain("PROVISIONAL_VALUATION");
    expect(quote.tax_side?.valuation?.provisional).toBe(true);
    expect(final).toMatchObject({ status: "calculated", basis: "final" });
    expect(final.tax_side?.valuation?.provisional).toBe(false);
    expect(quote.tax_side?.tax_amount).not.toEqual(final.tax_side?.tax_amount);
    expect(run(facts("quote"))).toEqual(quote);
    expect(run(facts("final"))).toEqual(final);
  });

  it("final with a valuation not at the tax point: needs_review", () => {
    const d = run(baseInput({ basis: "final", facts: { valuation: { as_of: quoteTime } } }));
    expect(d).toMatchObject({
      status: "needs_review",
      review_reasons: ["VALUATION_NOT_AT_TAX_POINT"],
      tax_side: null,
    });
  });
});

describe("stablecoins and valuation", () => {
  it("missing valuation: needs_review", () => {
    expect(run(baseInput({ facts: { valuation: null } })).review_reasons).toEqual([
      "VALUATION_MISSING",
    ]);
  });

  it("valuation of another asset: needs_review", () => {
    expect(run(baseInput({ facts: { valuation: { asset_id: "eurc" } } })).review_reasons).toEqual([
      "VALUATION_ASSET_MISMATCH",
    ]);
  });

  it("depeg recorded exactly: rate 0.9998, parity 1 -> -0.0002", () => {
    const d = run(
      baseInput({
        facts: { valuation: { rate: "0.9998", peg: { currency: "USD", parity: "1" } } },
      }),
    );
    expect(d.tax_side?.valuation?.peg).toEqual({
      currency: "USD",
      parity: r("1"),
      depeg: rational(-1n, 5000n),
    });
    expect(d.tax_side?.taxable_base).toEqual(mul(rational(20_000n, 1_000_000n), r("0.9998")));
    expect(d.explanation_codes).toContain("STABLECOIN_DEPEG");
  });

  it("the pack must treat crypto like money and value it at the tax point", () => {
    expect(
      run(baseInput(), {
        ...packs,
        DE: fixturePack("DE", { "crypto.consideration_treatment": "barter" }),
      }).review_reasons,
    ).toEqual(["CRYPTO_TREATMENT_NOT_SUPPORTED"]);
    expect(
      run(baseInput(), {
        ...packs,
        DE: fixturePack("DE", { "crypto.valuation_rule": "not_addressed" }),
      }).review_reasons,
    ).toEqual(["CRYPTO_VALUATION_RULE_NOT_SUPPORTED"]);
  });

  it("fiat payment: no valuation needed", () => {
    const d = run(
      baseInput({
        facts: {
          consideration: {
            is_fiat: true,
            fiat_currency: "EUR",
            asset_id: "eur",
            decimals: 2,
            amount_atomic: 1000n,
          },
          valuation: null,
        },
      }),
    );
    expect(d).toMatchObject({
      status: "calculated",
      tax_side: { valuation_currency: "EUR", valuation: null },
    });
    expect(d.tax_side?.tax_amount).toEqual(r("2.30"));
    expect(
      run(baseInput({ facts: { consideration: { is_fiat: true, fiat_currency: null } } }))
        .review_reasons,
    ).toEqual(["FIAT_CURRENCY_MISSING"]);
  });
});

describe("output", () => {
  it("carries ids, versions, rounding policy and the pack used", () => {
    const d = run();
    expect(d).toMatchObject({
      determination_id: "det-1",
      payment_ref: "pay-1",
      supply_id: "supply-1",
      facts_snapshot_hash: "facts-hash-1",
      obligation_snapshot_id: "obl-1",
      jurisdiction: "DE",
      tax_type: "vat",
      rounding_policy_id: "DE-Q29-rounding_mode",
      rule_pack: { jurisdiction: "DE", version: "de-fixture-1", content_hash: null },
      engine_version: ENGINE_VERSION,
    });
    const withHash = run(baseInput(), {
      ...packs,
      DE: { ...packs.DE, content_hash: "f".repeat(64) } as typeof packs.DE,
    });
    expect(withHash.rule_pack?.content_hash).toBe("f".repeat(64));
  });

  it("not calculated -> every amount is null", () => {
    const d = run(baseInput({ facts: { supply: { ess_classification: { value: "unknown" } } } }));
    expect(d).toMatchObject({
      status: "needs_review",
      rate: null,
      payment_side: null,
      tax_side: null,
      mechanism: null,
      liability: null,
      vat_category: null,
      exemption_reason_code: null,
      rounding_policy_id: null,
    });
  });

  it("every rule_id in the output comes from a pack passed in or the EU procedure table", () => {
    const procedure = new Set(ALL_PROCEDURE_STEPS.map((s) => s.rule_id));
    const d = run(domesticPl({ facts: { fx: [nbp()] } }), { ...packs, PL: plPack() });
    for (const ref of d.rule_refs) {
      if (ref.kind === "procedure") expect(procedure.has(ref.rule_id)).toBe(true);
      else expect(ref.rule_id.startsWith(`${ref.jurisdiction ?? "?"}-Q`)).toBe(true);
    }
    for (const c of [...d.explanation_codes, ...d.review_reasons])
      expect(codeInfo(c)).toBeDefined();
  });

  it("parseEngineInput rejects money as a JS number", () => {
    const raw = {
      ...baseInput(),
      facts: {
        ...baseInput().facts,
        consideration: { ...baseInput().facts.consideration, amount_atomic: 20000 },
      },
    };
    expect(() => parseEngineInput(raw)).toThrow();
  });

  it("CODES.md matches the catalogue (run pnpm --filter @levyrail/core core:codes)", () => {
    expect(readFileSync(new URL("../CODES.md", import.meta.url), "utf8")).toBe(renderCodesMd());
  });
});

describe("properties", () => {
  const amount = fc.bigInt({ min: 0n, max: 10n ** 30n });
  const rateStr = fc.integer({ min: 0, max: 9999 }).map((n) => `0.${String(n).padStart(4, "0")}`);

  // Founder decision 2026-11-18: the brief's "net + tax = value" applies to tax-inclusive prices;
  // for tax-exclusive prices net = value and tax = value x rate (tax on top, V2.1 appendix D).
  it("inclusive: net + tax = value; exclusive: net = value, tax = value x rate; reverse charge: tax 0", () => {
    fc.assert(
      fc.property(
        amount,
        fc.integer({ min: 0, max: 18 }),
        rateStr,
        fc.boolean(),
        fc.boolean(),
        (atomic, decimals, rate, inclusive, b2b) => {
          const p = { ...packs, DE: fixturePack("DE", { "tax.electronic_services_rate": rate }) };
          const base = b2b ? businessCustomer() : {};
          const input = baseInput({
            ...base,
            facts: {
              ...base.facts,
              supply: { price_includes_tax: inclusive },
              consideration: { amount_atomic: atomic, decimals },
            },
          });
          const d = determineTax(input, p);
          expect(d.status).toBe("calculated");
          const value = rational(atomic, 10n ** BigInt(decimals));
          const net = d.payment_side?.net ?? r("-1");
          const tax = d.payment_side?.tax ?? r("-1");
          if (b2b) {
            expect(isZero(tax)).toBe(true);
            expect(equals(net, value)).toBe(true);
          } else if (inclusive) {
            expect(equals(add(net, tax), value)).toBe(true);
          } else {
            expect(equals(net, value)).toBe(true);
            expect(equals(tax, mul(value, r(rate)))).toBe(true);
          }
        },
      ),
    );
  });

  it("deterministic, and never calculated when a used rule value is needs_review", () => {
    const paths = [
      "tax.electronic_services_rate",
      "tax.currency",
      "crypto.valuation_rule",
      "rounding.invoice.mode",
      "tax.tax_type",
      "fx.invoice.source",
    ];
    fc.assert(
      fc.property(fc.constantFrom(...paths), fc.boolean(), (path, b2b) => {
        const p = { ...packs, DE: fixturePack("DE", { [path]: NEEDS_REVIEW }) };
        const input = baseInput(b2b ? businessCustomer() : {});
        const d = determineTax(input, p);
        expect(determineTax(input, p)).toEqual(d);
        const used = d.rule_refs.some((x) => x.jurisdiction === "DE" && x.path === path);
        if (used) expect(d.status).not.toBe("calculated");
        if (d.status !== "calculated") {
          expect([d.rate, d.payment_side, d.tax_side, d.mechanism, d.liability]).toEqual([
            null,
            null,
            null,
            null,
            null,
          ]);
        }
      }),
    );
  });
});
