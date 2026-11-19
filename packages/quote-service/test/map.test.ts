import { decodeExact } from "@levyrail/contracts";
import { type TaxDetermination, determineTax } from "@levyrail/core";
import { equals, rational } from "@levyrail/money";
import { describe, expect, it } from "vitest";
import { buildFacts, engineInput, mapOption, quoteHead } from "../src/index.js";
import { NOW, USDC_BASE, plPack, POLICY, request, must } from "./harness.js";
import { QuotePolicy } from "../src/policy.js";

const OBL = {
  supplier: {
    eu_b2c_threshold: "unknown",
    reduced_evidence_threshold: "unknown",
    snapshot_id: "s",
  },
} as const;

function determination(incl: boolean, price: string): TaxDetermination {
  const req = request({ price_includes_tax: incl });
  const o = { ...must(req.options[0]), price_atomic: price };
  const facts = buildFacts(
    {
      orgId: "org",
      policy: QuotePolicy.parse(POLICY),
      request: req,
      at: NOW,
      fxMethod: { method: "default", elected_from: null },
      election: { elected: false, from: null },
      profile: null,
    },
    o,
    {
      asset_id: USDC_BASE,
      fiat: "USD",
      rate: "1",
      source: "t",
      as_of: NOW.toISOString(),
      peg: { currency: "USD", parity: "1" },
    },
    [
      {
        from: "USD",
        to: "PLN",
        rate: "40/9",
        source: "NBP",
        rate_date: "2026-11-18",
        selection: "last_published_before_anchor",
        anchor_date: "2026-11-19",
      },
    ],
  );
  return determineTax(
    engineInput(
      facts,
      {
        determination_id: "d",
        quote_id: "q",
        facts_snapshot_hash: "h".repeat(64),
        payment_ref: null,
        supply_id: null,
      },
      OBL,
    ),
    { PL: plPack() },
  );
}

describe("mapOption keeps every field of the engine's output", () => {
  for (const [name, incl, price] of [
    ["price excluding tax", false, "1230000"],
    ["price including tax, rate 40/9 FX (not a finite decimal)", true, "1230000"],
  ] as const) {
    it(name, () => {
      const d = determination(incl, price);
      expect(d.status).toBe("calculated");
      const m = mapOption({ ...must(request().options[0]), price_atomic: price }, d);
      if (!m.ok) throw new Error(m.reason);
      const o = m.option;
      const ps = must(d.payment_side);
      const ts = must(d.tax_side);
      // payment side
      const paid = (ps.net.num * ps.tax.den + ps.tax.num * ps.net.den) * 10n ** 6n;
      expect(BigInt(o.payment.amount_atomic) * ps.net.den * ps.tax.den).toBe(paid);
      expect(o.payment.asset_id).toBe(USDC_BASE);
      expect(o.payment.decimals).toBe(6);
      expect(equals(decodeExact(o.price_split.net), ps.net)).toBe(true);
      expect(equals(decodeExact(o.price_split.tax), ps.tax)).toBe(true);
      // tax side
      expect(o.tax.tax_currency).toBe(ts.tax_currency);
      expect(equals(decodeExact(o.tax.taxable_base), must(ts.taxable_base_tax_currency))).toBe(
        true,
      );
      expect(equals(decodeExact(o.tax.tax_amount), must(ts.tax_amount_tax_currency))).toBe(true);
      expect(equals(decodeExact(o.tax.rate), must(d.rate))).toBe(true);
      expect(equals(decodeExact(must(o.tax.fx).rate), must(ts.fx).rate)).toBe(true);
      expect(o.tax.fx).toMatchObject({
        source: "NBP",
        rate_date: "2026-11-18",
        method: must(ts.fx).date_rule,
      });
      expect(must(o.tax.fx).anchor).toContain("PL-");
      expect(equals(decodeExact(must(o.tax.valuation).rate), rational(1n, 1n))).toBe(true);
      expect(o.tax.valuation).toMatchObject({
        source: "t",
        as_of: NOW.toISOString(),
        peg: "USD",
        depeg: false,
        method: "peg_parity_provisional",
      });
      expect(o.tax.rounding_policy_id).toBe(d.rounding_policy_id);
      // network side
      expect([o.scheme, o.network, o.pay_to]).toEqual([
        "exact",
        "eip155:8453",
        must(request().options[0]).pay_to,
      ]);
      expect(quoteHead(d)).toEqual({
        jurisdiction: d.jurisdiction,
        tax_type: d.tax_type,
        mechanism: d.mechanism,
        vat_category: d.vat_category,
        exemption_reason_code: d.exemption_reason_code,
        liability_role: must(d.liability).role,
      });
    });
  }

  it("refuses a payable that is not whole smallest units", () => {
    const d = determination(false, "1");
    expect(mapOption({ ...must(request().options[0]), price_atomic: "1" }, d)).toEqual({
      ok: false,
      status: "unsupported",
      reason: "PAYABLE_NOT_WHOLE_ATOMIC_UNITS",
    });
  });
});
