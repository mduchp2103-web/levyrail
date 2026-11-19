import type { PGlite } from "@electric-sql/pglite";
import { type Quote, quoteInfo, verifyQuote } from "@levyrail/contracts";
import {
  type Db,
  factsSnapshots,
  quoteEvents,
  taxDeterminations,
  taxQuoteOptions,
  taxQuotes,
} from "@levyrail/db";
import { asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeFx, FakeValuation, type QuoteServiceDeps, createQuote } from "../src/index.js";
import { NOW, USDC_BASE, USDC_SOL, deps, freshDb, request, must } from "./harness.js";

let client: PGlite;
let db: Db;
let org: string;
let d: QuoteServiceDeps;
beforeEach(async () => {
  ({ client, db, org } = await freshDb());
  d = await deps(db);
});
afterEach(async () => {
  await client.close();
});

const calculated = async (req = request()): Promise<{ quote: Quote; jws: string }> => {
  const r = await createQuote(d, org, req);
  if (r.status !== "calculated") throw new Error(`${r.status}: ${r.review_reasons.join(",")}`);
  return r;
};

describe("createQuote: Polish B2C (fake RulePack)", () => {
  it("1 USDC net at 23 %: payable 1.23, tax side in PLN, exact", async () => {
    const { quote: q } = await calculated();
    expect(q).toMatchObject({
      status: "calculated",
      state: "issued",
      jurisdiction: "PL",
      tax_type: "vat",
      mechanism: "standard",
      vat_category: "S",
      exemption_reason_code: null,
      liability_role: "seller",
      buyer_status_basis: "none",
      tax_profile_ref: null,
      seller_tax_id: "PL5260250995",
      invoice_policy: "per_transaction",
      resource: "https://seller.example/api/data",
      review_reasons: ["PROVISIONAL_VALUATION"],
      rule_packs: ["PL@pl-fixture-1"],
      issued_at: NOW.toISOString(),
      expires_at: new Date(NOW.getTime() + 300_000).toISOString(),
    });
    const [o] = q.options;
    expect(o).toMatchObject({
      payment: { asset_id: USDC_BASE, amount_atomic: "1230000", decimals: 6, display: "1.23" },
      price_split: { net: "1", tax: "0.23" },
      tax: {
        tax_currency: "PLN",
        taxable_base: "4",
        tax_amount: "0.92",
        rate: "0.23",
        fx: { rate: "4", source: "NBP", rate_date: "2026-11-18", method: "previous_business_day" },
        valuation: {
          method: "peg_parity_provisional",
          rate: "1",
          peg: "USD",
          depeg: false,
          as_of: NOW.toISOString(),
        },
      },
    });
    expect(q.evidence_receipt.url).toBe(
      `https://api.levyrail.test/v1/receipts/rcpt_${q.quote_id.slice(3)}`,
    );
  });

  it("asks the exchange rate for the previous business day, never for the tax point day", async () => {
    const fx = new FakeFx({ "NBP:USD/PLN": { rate: "4", rateDate: "2026-11-18" } });
    d = await deps(db, { fx });
    await calculated();
    expect(fx.queries).toEqual([
      { source: "NBP", base: "USD", quote: "PLN", date: "2026-11-18", maxDaysBack: 7 },
    ]);
  });

  it("price including tax: payable = price, net and tax split exactly", async () => {
    const r = request({ price_includes_tax: true });
    r.options[0] = { ...must(r.options[0]), price_atomic: "1230000" };
    const { quote: q } = await calculated(r);
    expect(q.options[0]?.payment.amount_atomic).toBe("1230000");
    expect(q.options[0]?.price_split).toEqual({ net: "1", tax: "0.23" });
  });

  it("a price whose payable is not whole smallest units is unsupported, never rounded", async () => {
    const r = request();
    r.options[0] = { ...must(r.options[0]), price_atomic: "1" }; // 1 × 1.23 = 1.23 atomic
    const out = await createQuote(d, org, r);
    expect(out).toMatchObject({
      status: "unsupported",
      quote: null,
      jws: null,
      review_reasons: ["PAYABLE_NOT_WHOLE_ATOMIC_UNITS"],
    });
    expect(await db.select().from(taxQuotes)).toHaveLength(0);
  });

  it("a TaxProfile token without a TaxProfile service: B2C, with the reason", async () => {
    const { quote: q } = await calculated(request({ tax_profile_token: "tp.token.value" }));
    expect(q.mechanism).toBe("standard");
    expect(q.options[0]?.price_split.tax).toBe("0.23");
    expect(q.review_reasons).toContain("TAX_PROFILE_SERVICE_UNAVAILABLE");
    expect(q.tax_profile_ref).toMatch(/^[0-9a-f]{64}$/);
    const info = quoteInfo(q, "a.b.c", true);
    expect(info).toMatchObject({ tax_profile_applied: false });
  });

  it("a declared tax id never changes the quote", async () => {
    const plain = await calculated();
    const declared = await calculated(request({ declared_tax_id: "DE129274202" }));
    expect(declared.quote.mechanism).toBe(plain.quote.mechanism);
    expect(declared.quote.options[0]?.payment).toEqual(plain.quote.options[0]?.payment);
  });

  it("two payment options (Base, Solana) give two options with their own asset and payee", async () => {
    const r = request();
    r.options.push({
      scheme: "exact",
      network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      asset_id: USDC_SOL,
      decimals: 6,
      pay_to:
        "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp:9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
      price_atomic: "2000000",
    });
    const { quote: q } = await calculated(r);
    expect(q.options.map((o) => [o.network, o.payment.asset_id, o.payment.amount_atomic])).toEqual([
      ["eip155:8453", USDC_BASE, "1230000"],
      ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", USDC_SOL, "2460000"],
    ]);
    expect(q.options[1]?.pay_to).toBe(r.options[1]?.pay_to);
  });
});

describe("createQuote: not calculated", () => {
  it("no seller policy: unsupported, nothing is guessed", async () => {
    d = await deps(db, { settings: { get: () => Promise.resolve(undefined) } });
    expect(await createQuote(d, org, request())).toMatchObject({
      status: "unsupported",
      quote: null,
      review_reasons: ["SELLER_QUOTE_POLICY_MISSING"],
    });
  });

  it("an invalid seller policy is unsupported", async () => {
    d = await deps(db, { policy: { establishment_country: "PL" } });
    expect(await createQuote(d, org, request())).toMatchObject({
      status: "unsupported",
      review_reasons: ["SELLER_QUOTE_POLICY_INVALID"],
    });
  });

  it("no valuation for the asset: the engine's own status and reason come back, no amount", async () => {
    d = await deps(db, { valuation: new FakeValuation({}) });
    const out = await createQuote(d, org, request());
    expect(out.quote).toBeNull();
    expect(out.status).not.toBe("calculated");
    expect(out.review_reasons).toContain("VALUATION_MISSING");
  });

  it("no exchange rate yet: pending_validation", async () => {
    d = await deps(db, { fx: new FakeFx({}) });
    expect(await createQuote(d, org, request())).toMatchObject({
      status: "pending_validation",
      review_reasons: ["FX_RATE_UNAVAILABLE"],
    });
  });

  it("a buyer abroad while the seller's thresholds are unknown: needs_review, facts still kept", async () => {
    const r = request({ buyer_evidence: { ip_country: "DE", declared_country: "DE" } });
    const out = await createQuote(d, org, r);
    expect(out).toMatchObject({
      status: "needs_review",
      quote: null,
      review_reasons: ["SMALL_SELLER_THRESHOLD_UNKNOWN"],
    });
    expect(await db.select().from(factsSnapshots)).toHaveLength(1);
  });
});

describe("createQuote: signing and storage", () => {
  it("the signed quote verifies against the published keys", async () => {
    const { quote, jws } = await calculated();
    const v = await verifyQuote(jws, d.signingKey.jwks, NOW);
    expect(v).toMatchObject({ ok: true, kid: d.signingKey.kid });
    expect(v.ok && v.quote).toEqual(quote);
    const other = await deps(db);
    expect((await verifyQuote(jws, other.signingKey.jwks, NOW)).ok).toBe(false);
  });

  it("stores snapshot, quote, options, lifecycle created → validated → issued, and the determination", async () => {
    const { quote: q, jws } = await calculated();
    const [snap] = await db.select().from(factsSnapshots);
    expect(snap?.hash).toBe(q.facts_snapshot_hash);
    const [row] = await db.select().from(taxQuotes).where(eq(taxQuotes.quoteId, q.quote_id));
    expect(row).toMatchObject({ jws, kid: d.signingKey.kid, status: "calculated", orgId: org });
    const opts = await db.select().from(taxQuoteOptions);
    expect(opts).toHaveLength(1);
    expect(opts[0]).toMatchObject({ amountAtomic: 1_230_000n, optionIndex: 0 });
    const events = await db
      .select({ state: quoteEvents.state })
      .from(quoteEvents)
      .orderBy(asc(quoteEvents.seq));
    expect(events.map((e) => e.state)).toEqual(["created", "validated", "issued"]);
    const [det] = await db.select().from(taxDeterminations);
    expect(det).toMatchObject({
      id: row?.quoteDeterminationId,
      basis: "quote",
      quoteId: q.quote_id,
      status: "calculated",
      jurisdiction: "PL",
      mechanism: "standard",
      taxableCurrency: "USD",
      taxCurrency: "PLN",
      rateNum: 23n,
      rateDen: 100n,
      taxInTaxCurrencyNum: 23n,
      taxInTaxCurrencyDen: 25n,
      factsSnapshotHash: q.facts_snapshot_hash,
    });
    expect(det?.reviewReasons).toEqual(["PROVISIONAL_VALUATION"]);
  });
});
