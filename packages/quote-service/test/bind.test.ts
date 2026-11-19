import type { PGlite } from "@electric-sql/pglite";
import type { Quote, QuoteBindRequest } from "@levyrail/contracts";
import { type Db, quoteBindings, quoteEvents, transactions } from "@levyrail/db";
import { asc } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  QuoteBindError,
  type QuoteServiceDeps,
  bindQuotePayment,
  createQuote,
} from "../src/index.js";
import { NOW, USDC_BASE, deps, freshDb, request } from "./harness.js";

let client: PGlite;
let db: Db;
let org: string;
let d: QuoteServiceDeps;
let quote: Quote;
let jws: string;
beforeEach(async () => {
  ({ client, db, org } = await freshDb());
  d = await deps(db);
  const r = await createQuote(d, org, request());
  if (r.status !== "calculated") throw new Error("setup");
  ({ quote, jws } = r);
});
afterEach(async () => {
  await client.close();
});

const PAY_TO = "eip155:8453:0x1111111111111111111111111111111111111111";
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

async function payment(n: number, amount = 1_230_000n) {
  await db.insert(transactions).values({
    orgId: org,
    rail: "x402",
    externalRef: `eip155:8453:${hash(n)}`,
    occurredAt: new Date(NOW.getTime() + 60_000),
    amountMinor: amount,
    assetId: USDC_BASE,
    assetRegistryVersion: "2026-11-18.1",
    assetDecimals: 6,
    kind: "sale",
  });
  return (over: Partial<QuoteBindRequest["payment"]> = {}, q = jws): QuoteBindRequest => ({
    quote: q,
    option_index: 0,
    payment: {
      protocol: "x402",
      network: "eip155:8453",
      transaction: hash(n),
      asset_id: USDC_BASE,
      amount_atomic: amount.toString(),
      payer: "eip155:8453:0x2222222222222222222222222222222222222222",
      pay_to: PAY_TO,
      settled_at: new Date(NOW.getTime() + 60_000).toISOString(),
      ...over,
    },
  });
}

describe("bindQuotePayment", () => {
  it("binds the right payment, once, and adds the bound event", async () => {
    const req = await payment(1);
    expect(await bindQuotePayment(d, org, req())).toEqual({
      outcome: "bound",
      quote_id: quote.quote_id,
      determination_status: "final",
      review_reasons: [],
    });
    const events = await db
      .select({ state: quoteEvents.state })
      .from(quoteEvents)
      .orderBy(asc(quoteEvents.seq));
    expect(events.map((e) => e.state)).toEqual(["created", "validated", "issued", "bound"]);
  });

  it("a second payment with the same single-use quote is already_bound", async () => {
    await bindQuotePayment(d, org, (await payment(1))());
    const second = await bindQuotePayment(d, org, (await payment(2))());
    expect(second).toMatchObject({
      outcome: "already_bound",
      determination_status: "needs_review",
      review_reasons: ["QUOTE_REUSED"],
    });
    expect(await db.select().from(quoteBindings)).toHaveLength(2);
  });

  it("a different amount than the quote's is amount_mismatch", async () => {
    const req = await payment(1, 1_000_000n);
    expect(await bindQuotePayment(d, org, req())).toMatchObject({
      outcome: "amount_mismatch",
      review_reasons: ["QUOTE_AMOUNT_MISMATCH"],
    });
  });

  it("a payment that settled after the quote expired is expired", async () => {
    const req = await payment(1);
    const late = new Date(Date.parse(quote.expires_at) + 1000).toISOString();
    expect(await bindQuotePayment(d, org, req({ settled_at: late }))).toMatchObject({
      outcome: "expired",
      review_reasons: ["QUOTE_EXPIRED"],
    });
  });

  it("a different payee is pay_to_mismatch", async () => {
    const req = await payment(1);
    const other = "eip155:8453:0x3333333333333333333333333333333333333333";
    expect((await bindQuotePayment(d, org, req({ pay_to: other }))).outcome).toBe(
      "pay_to_mismatch",
    );
  });

  it("a forged quote, an unknown payment or an inconsistent request is an error, not an outcome", async () => {
    const req = await payment(1);
    const forged = `${jws.slice(0, -4)}${jws.endsWith("AAAA") ? "BBBB" : "AAAA"}`;
    await expect(bindQuotePayment(d, org, req({}, forged))).rejects.toMatchObject({
      code: "quote_invalid",
    });
    await expect(bindQuotePayment(d, org, req({ transaction: hash(99) }))).rejects.toBeInstanceOf(
      QuoteBindError,
    );
    await expect(bindQuotePayment(d, org, req({ amount_atomic: "5" }))).rejects.toMatchObject({
      code: "payment_request_mismatch",
    });
    expect(await db.select().from(quoteBindings)).toHaveLength(0);
  });
});
