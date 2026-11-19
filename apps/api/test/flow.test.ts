import type { PGlite } from "@electric-sql/pglite";
import {
  EvidenceReceipt,
  PAYMENT_SETTLED,
  type PaymentSettledData,
  type Quote,
  type QuoteBindRequest,
  signWebhook,
  uuidv7,
  verifyQuote,
} from "@levyrail/contracts";
import { quoteBindings, rawEvents, transactions } from "@levyrail/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderOpenApi } from "../src/index.js";
import { NOW, SECRET, idemKey, post, request, setup } from "./harness.js";
import { USDC_BASE } from "../../../packages/quote-service/test/harness.js";
import { readFileSync } from "node:fs";

let t: Awaited<ReturnType<typeof setup>>;
let client: PGlite;
beforeEach(async () => {
  t = await setup();
  client = t.client;
});
afterEach(async () => {
  await client.close();
});

const PAYER = "eip155:8453:0x2222222222222222222222222222222222222222";
const TX = `0x${"ab".repeat(32)}`;

async function newQuote(): Promise<{ quote: Quote; jws: string }> {
  const k = await t.key("quotes:write");
  const res = await post(t.app, "/v1/quotes", request(), {
    Authorization: `Bearer ${k}`,
    "Idempotency-Key": idemKey(uuidv7()),
  });
  const { quote: jws } = (await res.json()) as { quote: string };
  const v = await verifyQuote(jws, t.quote.signingKey.jwks, NOW);
  if (!v.ok) throw new Error("quote");
  return { quote: v.quote, jws };
}

function settledEvent(quoteId: string | null, over: { tenant?: string; secret?: string } = {}) {
  const data: PaymentSettledData = {
    protocol: { name: "x402", version: 2, scheme: "exact" },
    payment: {
      amount: { value: "1230000", asset: USDC_BASE, decimals: 6 },
      network: "eip155:8453",
      payer: PAYER,
      payee: "eip155:8453:0x1111111111111111111111111111111111111111",
      transaction_ref: { tx_hash: TX, log_index: null, finality_state: "confirmed" },
    },
    quote_id: quoteId,
    option_index: quoteId === null ? null : 0,
    tax_profile_applied: false,
    quote_outcome: quoteId === null ? "not_used" : "bound",
    commercial_context: { resource: "https://seller.example/api/data" },
    evidence: { ip_country: "PL", declared_country: "PL", declared_tax_id: "PL5260250995" },
    evidence_refs: [],
  };
  const id = uuidv7();
  const body = JSON.stringify({
    specversion: "1.0",
    id,
    type: PAYMENT_SETTLED,
    source: "urn:levyrail:x402-middleware",
    subject: `eip155:8453:${TX}`,
    time: NOW.toISOString(),
    datacontenttype: "application/json",
    tenantid: over.tenant ?? t.org,
    recordedat: NOW.toISOString(),
    data,
  });
  const headers = signWebhook({
    id,
    timestamp: Math.floor(NOW.getTime() / 1000),
    payload: body,
    secrets: [over.secret ?? SECRET],
  });
  return { body, headers: { ...headers, "Content-Type": "application/cloudevents+json" } };
}

describe("connector webhook", () => {
  it("a wrong signature → 401 and nothing is written", async () => {
    const wrong = `whsec_${Buffer.alloc(32, 1).toString("base64")}`;
    const e = settledEvent(null, { secret: wrong });
    const res = await post(t.app, "/v1/connectors/x402/webhooks", e.body, e.headers);
    expect(res.status).toBe(401);
    expect(res.headers.get("Content-Type")).toBe("application/problem+json");
    expect(await t.db.select().from(rawEvents)).toHaveLength(0);
    expect(await t.db.select().from(transactions)).toHaveLength(0);
  });

  it("an unknown tenant looks the same as a wrong signature", async () => {
    const e = settledEvent(null, { tenant: uuidv7() });
    const res = await post(t.app, "/v1/connectors/x402/webhooks", e.body, e.headers);
    expect(res.status).toBe(401);
    expect(await t.db.select().from(rawEvents)).toHaveLength(0);
  });

  it("a signed event is stored once; a repeat is a duplicate", async () => {
    const e = settledEvent(null);
    const first = await post(t.app, "/v1/connectors/x402/webhooks", e.body, e.headers);
    expect(first.status).toBe(200);
    expect(((await first.json()) as { results: { status: string }[] }).results[0]?.status).toBe(
      "created",
    );
    const again = await post(t.app, "/v1/connectors/x402/webhooks", e.body, e.headers);
    expect(((await again.json()) as { results: { status: string }[] }).results[0]?.status).toBe(
      "duplicate",
    );
    expect(await t.db.select().from(transactions)).toHaveLength(1);
  });

  it("generic events need a connectors:write key", async () => {
    const k = await t.key("quotes:write");
    const res = await post(
      t.app,
      "/v1/connectors/generic/events",
      {},
      {
        Authorization: `Bearer ${k}`,
      },
    );
    expect(res.status).toBe(403);
  });
});

describe("bind and receipt", () => {
  async function bound() {
    const { quote, jws } = await newQuote();
    const e = settledEvent(quote.quote_id);
    await post(t.app, "/v1/connectors/x402/webhooks", e.body, e.headers);
    const k = await t.key("quotes:bind");
    const req: QuoteBindRequest = {
      quote: jws,
      option_index: 0,
      payment: {
        protocol: "x402",
        network: "eip155:8453",
        transaction: TX,
        asset_id: USDC_BASE,
        amount_atomic: "1230000",
        payer: PAYER,
        pay_to: "eip155:8453:0x1111111111111111111111111111111111111111",
        settled_at: NOW.toISOString(),
      },
    };
    const h = { Authorization: `Bearer ${k}`, "Idempotency-Key": idemKey("bind-1") };
    return { quote, req, h };
  }

  it("binds, replays the same answer, and a second bind with a new key is already bound", async () => {
    const { quote, req, h } = await bound();
    const path = `/v1/quotes/${quote.quote_id}/bind`;
    const first = await post(t.app, path, req, h);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ outcome: "bound", determination_status: "final" });
    const replay = await post(t.app, path, req, h);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await t.db.select().from(quoteBindings)).toHaveLength(1);
    const second = await post(t.app, path, req, { ...h, "Idempotency-Key": idemKey("bind-2") });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ code: "quote_already_bound" });
  });

  it("a quote in the body that is not the quote in the path → 400", async () => {
    const { req, h } = await bound();
    const res = await post(t.app, "/v1/quotes/qt_other/bind", req, h);
    expect(res.status).toBe(400);
  });

  it("the public receipt exists after the bind and carries no personal data", async () => {
    const { quote, req, h } = await bound();
    await post(t.app, `/v1/quotes/${quote.quote_id}/bind`, req, h);
    const res = await t.app.request(`/v1/receipts/${quote.evidence_receipt.receipt_id}`);
    expect(res.status).toBe(200);
    const text = await res.text();
    const receipt = EvidenceReceipt.parse(JSON.parse(text));
    expect(receipt).toMatchObject({
      is_tax_invoice: false,
      quote_id: quote.quote_id,
      payment: { network: "eip155:8453", tx_hash: TX },
      invoice_status: "not_started",
    });
    // Scan: no wallet, no country, no tax id, no amount, anywhere in the body.
    for (const secret of [PAYER, "0x2222", "PL5260250995", "country", "payer", "tax_id", "1230000"])
      expect(text).not.toContain(secret);
    expect(Object.keys(receipt).sort()).toEqual(
      [
        "determination_id",
        "document_type",
        "hash_alg",
        "invoice_status",
        "is_tax_invoice",
        "issued_at",
        "payment",
        "quote_id",
        "receipt_id",
        "record_hash",
        "statement",
      ].sort(),
    );
  });
});

describe("OpenAPI", () => {
  it("openapi.json is what the contracts generate", () => {
    const committed: unknown = JSON.parse(
      readFileSync(new URL("../openapi.json", import.meta.url), "utf8"),
    );
    expect(committed).toEqual(JSON.parse(renderOpenApi()));
  });
});
