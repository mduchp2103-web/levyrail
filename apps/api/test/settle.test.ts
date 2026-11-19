import type { PGlite } from "@electric-sql/pglite";
import { PAYMENT_SETTLED, type Quote, jcsSha256, uuidv7 } from "@levyrail/contracts";
import {
  observations,
  quoteBindings,
  quoteEvents,
  rawEvents,
  taxDeterminations,
  transactions,
} from "@levyrail/db";
import { type QuoteServiceDeps, createQuote } from "@levyrail/quote-service";
import { asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { settlePayment } from "../src/index.js";
import { NOW, must, request, setup } from "./harness.js";
import { USDC_BASE } from "../../../packages/quote-service/test/harness.js";

let t: Awaited<ReturnType<typeof setup>>;
let client: PGlite;
beforeEach(async () => {
  t = await setup();
  client = t.client;
});
afterEach(async () => {
  await client.close();
});

const BASE_PAYEE = "eip155:8453:0x1111111111111111111111111111111111111111";
const SETTLED = new Date(NOW.getTime() + 60_000);

async function quoteFor(): Promise<Quote> {
  const out = await createQuote(t.quote, t.org, request());
  if (out.status !== "calculated") throw new Error(`${out.status} ${out.review_reasons.join()}`);
  return out.quote;
}

/** What a configured price source would answer for a final determination (tests only). */
const provider: QuoteServiceDeps["valuation"] = {
  valueAt: (asset, at) =>
    Promise.resolve({
      asset_id: asset,
      fiat: "USD",
      rate: "1",
      source: "test-price-provider",
      as_of: at.toISOString(),
    }),
};

/** A stored payment plus the CloudEvent the middleware sent for it. */
async function payment(
  n: number,
  p: { quoteId: string | null; outcome?: "bound" | "gross_fallback" | "not_used"; amount?: bigint },
): Promise<string> {
  const amount = p.amount ?? 1_230_000n;
  const network = "eip155:8453";
  const ref = `${network}:tx${String(n)}`;
  const [row] = await t.db
    .insert(transactions)
    .values({
      orgId: t.org,
      rail: "x402",
      externalRef: ref,
      occurredAt: SETTLED,
      amountMinor: amount,
      assetId: USDC_BASE,
      assetRegistryVersion: "2026-11-18.1",
      assetDecimals: 6,
      kind: "sale",
    })
    .returning();
  const payload = {
    specversion: "1.0",
    id: uuidv7(),
    type: PAYMENT_SETTLED,
    source: "urn:levyrail:x402-middleware",
    time: SETTLED.toISOString(),
    datacontenttype: "application/json",
    tenantid: t.org,
    recordedat: SETTLED.toISOString(),
    data: {
      protocol: { name: "x402", version: 2, scheme: "exact" },
      payment: {
        amount: { value: amount.toString(), asset: USDC_BASE, decimals: 6 },
        network,
        payer: null,
        payee: BASE_PAYEE,
        transaction_ref: {
          tx_hash: `tx${String(n)}`,
          log_index: null,
          finality_state: "confirmed",
        },
      },
      quote_id: p.quoteId,
      option_index: p.quoteId === null ? null : 0,
      tax_profile_applied: false,
      quote_outcome: p.outcome ?? (p.quoteId === null ? "not_used" : "bound"),
      commercial_context: { resource: null },
      evidence: { ip_country: "PL", declared_country: "PL", declared_tax_id: null },
      evidence_refs: [],
    },
  };
  const [raw] = await t.db
    .insert(rawEvents)
    .values({
      orgId: t.org,
      rail: "x402",
      sourceRef: ref,
      payload,
      payloadHash: jcsSha256(payload),
    })
    .returning();
  await t.db.insert(observations).values({
    transactionId: must(row).id,
    rawEventId: must(raw).id,
    source: "middleware",
    correlationKeys: {},
    observedAt: SETTLED,
  });
  return must(row).id;
}

const finals = () =>
  t.db.select().from(taxDeterminations).where(eq(taxDeterminations.basis, "final"));

describe("final determination at settlement", () => {
  it("with a price source configured, a payment bound to its quote is calculated at the real tax point and fully linked", async () => {
    const q = await quoteFor();
    const id = await payment(1, { quoteId: q.quote_id });
    const r = await settlePayment({ ...t.quote, valuation: provider }, t.org, id);
    expect(r).toMatchObject({ status: "calculated", bind: "bound", created: true });
    const [d] = await finals();
    expect(d).toMatchObject({
      id: r.determinationId,
      basis: "final",
      status: "calculated",
      quoteId: q.quote_id,
      transactionId: id,
      jurisdiction: "PL",
      taxableCurrency: "USD",
      taxCurrency: "PLN",
      // 1 USDC net × 1 USD × 23 % × 4 PLN/USD = 0.92 PLN, exact
      taxInTaxCurrencyNum: 23n,
      taxInTaxCurrencyDen: 25n,
    });
    expect(d?.computedAt.toISOString()).toBe(SETTLED.toISOString());
    expect(d?.factsSnapshotHash).toMatch(/^[0-9a-f]{64}$/);
    const events = await t.db
      .select({ state: quoteEvents.state })
      .from(quoteEvents)
      .orderBy(asc(quoteEvents.seq));
    expect(events.map((e) => e.state)).toEqual(["created", "validated", "issued", "bound"]);
    expect(await t.db.select().from(quoteBindings)).toHaveLength(1);
  });

  it("settling again returns the stored determination and changes nothing", async () => {
    const q = await quoteFor();
    const id = await payment(1, { quoteId: q.quote_id });
    const first = await settlePayment({ ...t.quote, valuation: provider }, t.org, id);
    const again = await settlePayment({ ...t.quote, valuation: provider }, t.org, id);
    expect(again).toMatchObject({ determinationId: first.determinationId, created: false });
    expect(await finals()).toHaveLength(1);
    expect(await t.db.select().from(quoteBindings)).toHaveLength(1);
  });

  it("a second payment with the same single-use quote: already_bound, final needs_review QUOTE_REUSED", async () => {
    const q = await quoteFor();
    await settlePayment(
      { ...t.quote, valuation: provider },
      t.org,
      await payment(1, { quoteId: q.quote_id }),
    );
    const second = await settlePayment(
      { ...t.quote, valuation: provider },
      t.org,
      await payment(2, { quoteId: q.quote_id }),
    );
    expect(second).toMatchObject({
      status: "needs_review",
      bind: "already_bound",
      reviewReasons: ["QUOTE_REUSED"],
    });
    const rows = await finals();
    expect(rows.map((d) => d.status).sort()).toEqual(["calculated", "needs_review"]);
    expect(rows.find((d) => d.status === "needs_review")).toMatchObject({
      quoteId: q.quote_id,
      reviewReasons: ["QUOTE_REUSED"],
    });
  });

  it("a stablecoin has no accepted price yet: needs_review VALUATION_PROVIDER_NOT_CONFIGURED", async () => {
    const q = await quoteFor();
    const r = await settlePayment(t.quote, t.org, await payment(1, { quoteId: q.quote_id }));
    expect(r).toMatchObject({
      status: "needs_review",
      bind: "bound",
      reviewReasons: ["VALUATION_PROVIDER_NOT_CONFIGURED"],
    });
    const [d] = await finals();
    expect(d).toMatchObject({ status: "needs_review", rateNum: null, taxNum: null });
  });

  it("a payment of another amount than the quote: amount_mismatch → needs_review", async () => {
    const q = await quoteFor();
    const r = await settlePayment(
      t.quote,
      t.org,
      await payment(1, { quoteId: q.quote_id, amount: 1_000_000n }),
    );
    expect(r).toMatchObject({ status: "needs_review", reviewReasons: ["QUOTE_AMOUNT_MISMATCH"] });
  });

  it.each(["gross_fallback", "not_used"] as const)(
    "no quote (%s): needs_review NO_BOUND_QUOTE",
    async (outcome) => {
      const r = await settlePayment(t.quote, t.org, await payment(1, { quoteId: null, outcome }));
      expect(r).toMatchObject({
        status: "needs_review",
        reviewReasons: ["NO_BOUND_QUOTE"],
        bind: null,
      });
      expect(await t.db.select().from(quoteBindings)).toHaveLength(0);
    },
  );
});

describe("worker", () => {
  it("processes queued payments in the background and survives a failing one", async () => {
    const q = await quoteFor();
    const id = await payment(1, { quoteId: q.quote_id });
    t.worker.notify(t.org, uuidv7()); // unknown payment: logged, skipped
    t.worker.notify(t.org, id);
    await t.worker.idle();
    // The harness worker has no price source: a stablecoin waits for a person.
    expect((await finals()).map((d) => d.reviewReasons)).toEqual([
      ["VALUATION_PROVIDER_NOT_CONFIGURED"],
    ]);
  });
});
