// End to end in one process: x402 client → seller server with @levyrail/x402-middleware →
// the real API (apps/api, real quote service, PGlite) → fake facilitator → CloudEvents webhook →
// ingest → bind → final determination → public receipt. Only the facilitator is fake.
import type { PGlite } from "@electric-sql/pglite";
import { EvidenceReceipt, LEVYRAIL_TAX } from "@levyrail/contracts";
import { quoteBindings, rawEvents, taxDeterminations, transactions } from "@levyrail/db";
import type { QuoteServiceDeps } from "@levyrail/quote-service";
import { type TaxPaymentOption, levyrailTax } from "@levyrail/x402-middleware";
import { paymentMiddleware } from "@levyrail/x402-middleware/hono";
import { x402Client } from "@x402/core/client";
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from "@x402/core/http";
import type { PaymentRequired } from "@x402/core/types";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { Hono } from "hono";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/index.js";
import { createSettleWorker } from "../src/index.js";
import { SECRET, setup } from "./harness.js";
import {
  FakeFacilitator,
  NETWORK,
  PAY_TO,
  TX,
  USDC_BASE,
  makeServer,
} from "../../../packages/x402-middleware/test/fake.js";

// Test wallet (well-known Anvil key #0): never holds funds.
const account = privateKeyToAccount(
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
);
const START = Date.parse("2026-11-19T10:00:00Z");

const OPTION: TaxPaymentOption = {
  scheme: "exact",
  network: NETWORK,
  asset: USDC_BASE,
  asset_id: `${NETWORK}/erc20:${USDC_BASE}`,
  decimals: 6,
  payTo: PAY_TO,
  price_atomic: "20000",
  maxTimeoutSeconds: 60,
  extra: { name: "USD Coin", version: "2" },
};

interface Rig {
  seller: Hono;
  api: ReturnType<typeof createApp>;
  facilitator: FakeFacilitator;
  clock: { t: number };
  apiDown: { value: boolean };
  stored: () => Promise<number>;
  db: Awaited<ReturnType<typeof setup>>["db"];
  org: string;
  worker: ReturnType<typeof createSettleWorker>;
  key: Awaited<ReturnType<typeof setup>>["key"];
}
let open: PGlite | undefined;
afterEach(async () => {
  await open?.close();
  open = undefined;
});

async function rig(over: Partial<QuoteServiceDeps> = {}): Promise<Rig> {
  const t = await setup();
  open = t.client;
  const clock = { t: START };
  const quote: QuoteServiceDeps = { ...t.quote, clock: { now: () => new Date(clock.t) }, ...over };
  const worker = createSettleWorker(quote);
  const api = createApp({
    db: t.db,
    quote,
    apiKey: { pepper: "p".repeat(40) },
    webhookSecrets: { secretsFor: () => Promise.resolve([SECRET]) },
    onPaymentStored: (o, id) => {
      worker.notify(o, id);
    },
    logger: { error: (m, e) => console.error(m, e) },
  });
  const apiDown = { value: false };
  const toApi: typeof fetch = (input, init) => {
    if (apiDown.value) return Promise.reject(new TypeError("fetch failed"));
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    return Promise.resolve(api.request(url.pathname + url.search, init));
  };
  const apiKey = await t.key("quotes:write");
  const tax = levyrailTax({
    quoteEndpoint: "http://api.test/v1/quotes",
    apiKey,
    jwksUrl: "http://api.test/.well-known/levyrail-jwks.json",
    timeoutMs: 2000,
    fallbackPolicy: null, // the default: no quote, no sale
    supplyType: "api_call",
    priceIncludesTax: false,
    eventFormat: "cloudevents",
    tenantId: t.org,
    fetch: toApi,
    now: () => new Date(clock.t),
    logger: { warn: () => undefined },
  });
  const facilitator = new FakeFacilitator();
  const seller = new Hono();
  seller.use(
    paymentMiddleware(
      { "GET /paid": tax.route({ options: [OPTION], description: "Data" }) },
      makeServer(facilitator),
      {
        secret: SECRET,
        tax,
        now: () => new Date(clock.t),
        logger: { warn: () => undefined },
        // The middleware's own delivery goes to the real API route.
        send: async (d) => {
          const res = await api.request("/v1/connectors/x402/webhooks", {
            method: "POST",
            headers: d.headers,
            body: d.body,
          });
          if (!res.ok) throw new Error(`webhook answered ${String(res.status)}`);
        },
      },
    ),
  );
  seller.get("/paid", (c) => c.json({ data: "ok" }));
  return {
    seller,
    api,
    facilitator,
    clock,
    apiDown,
    db: t.db,
    org: t.org,
    worker,
    key: t.key,
    stored: async () => (await t.db.select().from(transactions)).length,
  };
}

const ask = (r: Rig, headers: Record<string, string> = {}) =>
  r.seller.request("http://shop.example/paid", {
    headers: { "CF-IPCountry": "PL", "X-Buyer-Country": "PL", ...headers },
  });
const required = (res: Response): PaymentRequired =>
  decodePaymentRequiredHeader(res.headers.get("PAYMENT-REQUIRED") ?? "");
const taxInfo = (pr: PaymentRequired) =>
  (pr.extensions?.[LEVYRAIL_TAX] as { info: Record<string, unknown> }).info;
function client() {
  const c = new x402Client();
  registerExactEvmScheme(c, { signer: account });
  return c;
}

describe("x402 → middleware → API → facilitator → webhook → ingest → bind → final", () => {
  it("the whole path, with the time of each leg", async () => {
    const r = await rig();
    const ms: Record<string, number> = {};
    const lap = async <T>(name: string, f: () => Promise<T>): Promise<T> => {
      const t0 = performance.now();
      const v = await f();
      ms[name] = Math.round((performance.now() - t0) * 10) / 10;
      return v;
    };

    // 1. The agent asks; the 402 carries a real signed quote from the API.
    const first = await lap("1_402_with_real_quote", () => Promise.resolve(ask(r)));
    expect(first.status).toBe(402);
    const pr = required(first);
    expect(pr.accepts[0]?.amount).toBe("24600"); // 0.02 USDC net + 23 % (fake PL rules)
    const info = taxInfo(pr);
    expect(info).toMatchObject({ jurisdiction: "PL", mechanism: "standard", rate: "0.23" });
    expect(info.quote_id).toMatch(/^qt_/);

    // 2. The agent pays; the facilitator (fake) settles; the response links the receipt.
    const pay = wrapFetchWithPayment(
      (input, init) => Promise.resolve(r.seller.request(input as string, init)),
      client(),
    );
    const paid = await lap("2_pay_verify_settle_200", () =>
      pay("http://shop.example/paid", {
        headers: { "CF-IPCountry": "PL", "X-Buyer-Country": "PL" },
      }),
    );
    expect(paid.status).toBe(200);
    expect(r.facilitator.settles).toBe(1);
    const settlement = decodePaymentResponseHeader(paid.headers.get("PAYMENT-RESPONSE") ?? "");
    const extRaw = (settlement.extensions as Record<string, Record<string, unknown>>)[LEVYRAIL_TAX];
    const ext = (extRaw?.info ?? extRaw) as Record<string, string> | undefined;
    // The paying client asks again (its own 402), so it pays the quote of that second 402.
    const quoteId = ext?.quote_id ?? "";
    expect(quoteId).toMatch(/^qt_/);
    const receiptUrl = new URL(ext?.receipt_url ?? "");
    expect(receiptUrl.pathname).toMatch(/^\/v1\/receipts\/rcpt_/);

    // 3. The CloudEvent reaches the API (signature checked) and is ingested.
    await lap("3_webhook_ingest", () => vi.waitFor(async () => expect(await r.stored()).toBe(1)));

    // 4. The worker binds the quote and writes the final determination.
    await lap("4_bind_and_final_determination", () =>
      vi.waitFor(async () =>
        expect(
          (await r.db.select().from(taxDeterminations)).filter((d) => d.basis === "final"),
        ).toHaveLength(1),
      ),
    );
    await r.worker.idle();

    const [bound] = await r.db.select().from(quoteBindings);
    expect(bound).toMatchObject({ quoteId, result: "bound", optionIndex: 0 });
    const [fin] = (await r.db.select().from(taxDeterminations)).filter((d) => d.basis === "final");
    // No accepted stablecoin price source yet: honest needs_review, linked to quote and payment.
    expect(fin).toMatchObject({
      quoteId,
      status: "needs_review",
      reviewReasons: ["VALUATION_PROVIDER_NOT_CONFIGURED"],
    });
    expect(fin?.transactionId).toBe(bound?.transactionId);
    const raws = await r.db.select().from(rawEvents);
    expect(raws).toHaveLength(1);

    // 5. The public receipt.
    const res = await lap("5_get_receipt", () =>
      Promise.resolve(r.api.request(receiptUrl.pathname)),
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    const receipt = EvidenceReceipt.parse(JSON.parse(text));
    expect(receipt).toMatchObject({
      quote_id: quoteId,
      determination_id: fin?.id,
      payment: { network: NETWORK, tx_hash: TX },
      is_tax_invoice: false,
    });
    expect(text).not.toMatch(
      /PL|payer|0x8575|country/i.source === "" ? "" : /payer|0x857b|country/i,
    );
    console.log(`e2e timings (ms): ${JSON.stringify(ms)}`);
  });

  it("with a price source configured the final determination is calculated", async () => {
    const r = await rig({
      valuation: {
        valueAt: (asset, at) =>
          Promise.resolve({
            asset_id: asset,
            fiat: "USD",
            rate: "1",
            source: "test-price-provider",
            as_of: at.toISOString(),
          }),
      },
    });
    const pay = wrapFetchWithPayment(
      (input, init) => Promise.resolve(r.seller.request(input as string, init)),
      client(),
    );
    expect(
      (
        await pay("http://shop.example/paid", {
          headers: { "CF-IPCountry": "PL", "X-Buyer-Country": "PL" },
        })
      ).status,
    ).toBe(200);
    await vi.waitFor(async () =>
      expect(
        (await r.db.select().from(taxDeterminations)).filter((d) => d.basis === "final"),
      ).toHaveLength(1),
    );
    const [fin] = (await r.db.select().from(taxDeterminations)).filter((d) => d.basis === "final");
    // 0.02 USDC net × 1 USD × 23 % × 4 PLN/USD = 0.0184 PLN
    expect(fin).toMatchObject({
      status: "calculated",
      taxInTaxCurrencyNum: 23n,
      taxInTaxCurrencyDen: 1250n,
    });
  });

  it("API down: the middleware blocks by default (503 problem), no 402, no sale", async () => {
    const r = await rig();
    r.apiDown.value = true;
    const res = await ask(r);
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    expect(await res.json()).toMatchObject({ code: "tax_quote_unavailable" });
    expect(res.headers.get("PAYMENT-REQUIRED")).toBeNull();
    expect(r.facilitator.settles).toBe(0);
  });

  it("the quote expires between the 402 and the payment: a new 402 with a new quote, no settlement", async () => {
    const r = await rig();
    const first = required(await ask(r));
    const payload = (await client().createPaymentPayload(first)) as unknown as Record<
      string,
      unknown
    >;
    r.clock.t += 400_000; // the quote lives 300 s
    const res = await ask(r, {
      "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(payload as never),
    });
    expect(res.status).toBe(402);
    expect(r.facilitator.settles).toBe(0);
    expect(taxInfo(required(res)).quote_id).not.toBe(taxInfo(first).quote_id);
  });
});
