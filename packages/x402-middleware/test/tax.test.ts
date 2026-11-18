import { type FallbackPolicy, LEVYRAIL_TAX, type PaymentSettledData } from "@levyrail/contracts";
import { x402Client } from "@x402/core/client";
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from "@x402/core/http";
import { validatePaymentRequired } from "@x402/core/schemas";
import type { PaymentRequired } from "@x402/core/types";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { Hono } from "hono";
import { privateKeyToAccount } from "viem/accounts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type TaxPaymentOption, type X402Event, levyrailTax } from "../src/index.js";
import { paymentMiddleware } from "../src/hono.js";
import { FakeFacilitator, NETWORK, PAY_TO, USDC_BASE, makeServer } from "./fake.js";
import { FakeLevyrail, JWKS_URL, QUOTE_URL } from "./levyrail-fake.js";

// Test wallet (well-known Anvil key #0): never holds funds.
const account = privateKeyToAccount(
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
);
// Second option: same token, another recipient (the SDK client only pays assets it knows).
const PAY_TO_2 = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const SECRET = "whsec_" + Buffer.alloc(32, 9).toString("base64");

const USDC: TaxPaymentOption = {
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
const USDC_2: TaxPaymentOption = { ...USDC, payTo: PAY_TO_2, price_atomic: "18000" };

const grossPolicy = (maxCount = 100): FallbackPolicy => ({
  policy_ref: "pol_test",
  rules: [
    {
      match: { jurisdiction: "*", buyer_type: "unknown", supply_type: "*" },
      action: "gross_fallback",
      gross_prices: [
        {
          network: NETWORK,
          asset_id: USDC.asset_id,
          pay_to: `${NETWORK}:${PAY_TO}`,
          amount_atomic: "24600",
          net_atomic: "20000",
        },
      ],
      approved_by: "founder@example.com",
      approved_at: "2027-01-01T00:00:00Z",
      risk_limit: {
        max_count_per_day: maxCount,
        max_total_per_day: [{ asset_id: USDC.asset_id, amount_atomic: "100000000" }],
      },
    },
  ],
});
const blockAll: FallbackPolicy = {
  policy_ref: "pol_block",
  rules: [{ match: { jurisdiction: "*", buyer_type: "*", supply_type: "*" }, action: "block" }],
};

interface Harness {
  app: Hono;
  levyrail: FakeLevyrail;
  facilitator: FakeFacilitator;
  events: { body: string; event: X402Event }[];
  get: (headers?: Record<string, string>) => Promise<Response>;
  clock: { t: number };
}

async function harness(
  opts: { policy?: FallbackPolicy | null; options?: TaxPaymentOption[]; timeoutMs?: number } = {},
): Promise<Harness> {
  const levyrail = await FakeLevyrail.create();
  const clock = { t: Date.parse("2027-03-04T10:15:00Z") };
  levyrail.now = () => new Date(clock.t);
  const facilitator = new FakeFacilitator();
  const server = makeServer(facilitator);
  const tax = levyrailTax({
    quoteEndpoint: QUOTE_URL,
    apiKey: "test-key",
    jwksUrl: JWKS_URL,
    timeoutMs: opts.timeoutMs ?? 200,
    fallbackPolicy: opts.policy ?? null,
    supplyType: "electronic_service",
    priceIncludesTax: false,
    eventFormat: "cloudevents",
    tenantId: "org_test",
    fetch: levyrail.fetch,
    now: () => new Date(clock.t),
    logger: { warn: () => undefined },
  });
  const events: Harness["events"] = [];
  const app = new Hono();
  app.use(
    paymentMiddleware(
      { "GET /paid": tax.route({ options: opts.options ?? [USDC], description: "Weather" }) },
      server,
      {
        secret: SECRET,
        tax,
        now: () => new Date(clock.t),
        logger: { warn: () => undefined },
        send: (d, event) => {
          events.push({ body: d.body, event });
          return Promise.resolve();
        },
      },
    ),
  );
  app.get("/paid", (c) => c.json({ weather: "sunny" }));
  const get = async (headers: Record<string, string> = {}) =>
    app.request("http://shop.example/paid?city=x", { headers });
  return { app, levyrail, facilitator, events, get, clock };
}

const required = (res: Response): PaymentRequired => {
  const h = res.headers.get("PAYMENT-REQUIRED");
  if (h === null) throw new Error(`no PAYMENT-REQUIRED (status ${String(res.status)})`);
  return decodePaymentRequiredHeader(h);
};
const taxInfo = (pr: PaymentRequired) =>
  (pr.extensions?.[LEVYRAIL_TAX] as { info: Record<string, unknown> } | undefined)?.info ?? {};

function client(select?: (reqs: PaymentRequired["accepts"]) => PaymentRequired["accepts"][number]) {
  const c = new x402Client(select === undefined ? undefined : (_v, reqs) => select(reqs));
  registerExactEvmScheme(c, { signer: account });
  return c;
}

/** Pays the 402 by hand so a test can change headers or the payload. */
async function payManually(
  h: Harness,
  pr: PaymentRequired,
  headers: Record<string, string> = {},
  edit?: (p: Record<string, unknown>) => void,
) {
  const payload = (await client().createPaymentPayload(pr)) as unknown as Record<string, unknown>;
  edit?.(payload);
  return h.get({ ...headers, "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(payload as never) });
}

const settledData = (h: Harness) =>
  (JSON.parse(h.events[0]?.body ?? "{}") as { data: PaymentSettledData }).data;

let h: Harness;
beforeEach(async () => {
  h = await harness();
});

describe("1. B2C: quote before 402, official client pays, receipt link", () => {
  it("402 is spec-valid, the official client pays, Levyrail is not called again", async () => {
    const first = await h.get({ "CF-IPCountry": "PL" });
    expect(first.status).toBe(402);
    const pr = required(first);
    expect(() => validatePaymentRequired(pr)).not.toThrow();
    expect(pr.accepts[0]?.amount).toBe("24600");
    expect(taxInfo(pr)).toMatchObject({
      version: "1",
      mechanism: "standard",
      rate: "0.23",
      options: [{ amount_atomic: "24600", net: "0.02", tax: "0.0046" }],
    });
    expect(h.levyrail.requests[0]?.resource).toBe("http://shop.example/paid");

    const pay = wrapFetchWithPayment(
      (input, init) => Promise.resolve(h.app.request(input as string, init)),
      client(),
    );
    const callsBefore = h.levyrail.quoteCalls;
    const res = await pay("http://shop.example/paid?city=x", { headers: { "CF-IPCountry": "PL" } });
    expect(res.status).toBe(200);
    expect(h.facilitator.settles).toBe(1);
    // The paid request reused the quote from its own 402 (one new quote for that 402, none for the payment).
    expect(h.levyrail.quoteCalls - callsBefore).toBe(1);
    const receipt = decodePaymentResponseHeader(res.headers.get("PAYMENT-RESPONSE") ?? "");
    expect(JSON.stringify(receipt)).toContain("receipt_url");
    await vi.waitFor(() => {
      expect(h.events).toHaveLength(1);
    });
    expect(settledData(h)).toMatchObject({
      quote_outcome: "bound",
      option_index: 0,
      payment: { amount: { value: "24600", decimals: 6 } },
    });
  });

  it("X-Buyer-Tax-Id never shapes the quote", async () => {
    const res = await h.get({ "X-Buyer-Tax-Id": "PL5260001246", "X-Buyer-Country": "PL" });
    expect(required(res).accepts[0]?.amount).toBe("24600");
    expect(h.levyrail.requests[0]?.declared_tax_id).toBeNull();
  });
});

describe("2. TaxProfile before the price, never after", () => {
  it("a profile on the first request gives a reverse-charge price", async () => {
    const pr = required(await h.get({ "LEVYRAIL-TAX-PROFILE": "tp_business" }));
    expect(pr.accepts[0]?.amount).toBe("20000");
    expect(taxInfo(pr)).toMatchObject({ mechanism: "reverse_charge", tax_profile_applied: true });
  });
  it("a profile that first appears with the payment: no settlement, a new 402", async () => {
    const pr = required(await h.get());
    const res = await payManually(h, pr, { "LEVYRAIL-TAX-PROFILE": "tp_business" });
    expect(res.status).toBe(402);
    expect(h.facilitator.settles).toBe(0);
    expect(required(res).accepts[0]?.amount).toBe("20000");
  });
});

describe("3-4. the quote in the payment must hold", () => {
  it("expired between the 402 and the payment: a new 402, no settlement", async () => {
    h.levyrail.mode.expiresInSeconds = 10;
    const pr = required(await h.get());
    h.clock.t += 60_000;
    const res = await payManually(h, pr);
    expect(res.status).toBe(402);
    expect(h.facilitator.settles).toBe(0);
  });
  it("tampered quote signature: no settlement", async () => {
    const pr = required(await h.get());
    const res = await payManually(h, pr, {}, (p) => {
      const info = (p.extensions as Record<string, { info: { quote: string } }>)[LEVYRAIL_TAX]
        ?.info;
      if (info !== undefined) info.quote = `${info.quote.slice(0, -4)}AAAA`;
    });
    expect(res.status).toBe(402);
    expect(h.facilitator.settles).toBe(0);
  });
  it("client changes the amount: no settlement", async () => {
    const pr = required(await h.get());
    const res = await payManually(h, pr, {}, (p) => {
      (p.accepted as { amount: string }).amount = "20000";
    });
    expect(res.status).toBe(402);
    expect(h.facilitator.settles).toBe(0);
  });
});

describe("5-6. no usable quote: fallback policy", () => {
  it("timeout with policy block → 503 problem, Retry-After, no 402", async () => {
    h.levyrail.mode.delayMs = 1000;
    const res = await h.get();
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    expect(res.headers.get("Retry-After")).toBe("30");
    expect(await res.json()).toMatchObject({
      code: "tax_quote_unavailable",
      detail: "levyrail_timeout",
    });
    expect(res.headers.get("PAYMENT-REQUIRED")).toBeNull();
  });

  it("timeout with gross_fallback → 402 at the seller's gross price; paying records gross_fallback; then the risk limit blocks", async () => {
    const g = await harness({ policy: grossPolicy(1) });
    g.levyrail.mode.delayMs = 1000;
    const pr = required(await g.get());
    expect(pr.accepts[0]?.amount).toBe("24600");
    expect(taxInfo(pr)).toMatchObject({
      fallback: { reason: "levyrail_timeout", policy_ref: "pol_test" },
    });
    const res = await payManually(g, pr);
    expect(res.status).toBe(200);
    await vi.waitFor(() => {
      expect(g.events).toHaveLength(1);
    });
    expect(settledData(g)).toMatchObject({ quote_outcome: "gross_fallback", quote_id: null });
    expect((await g.get()).status).toBe(503);
  });

  it.each(["pending_validation", "needs_review", "unsupported"] as const)(
    "quote %s → policy decides",
    async (status) => {
      h.levyrail.mode.status = status;
      expect((await h.get()).status).toBe(503);
      const g = await harness({ policy: grossPolicy() });
      g.levyrail.mode.status = status;
      expect(required(await g.get()).accepts[0]?.amount).toBe("24600");
    },
  );
});

describe("7. two payment options", () => {
  it("whichever option the client picks, amount and option match it", async () => {
    const two = await harness({ options: [USDC, USDC_2] });
    const pr = required(await two.get());
    expect(pr.accepts.map((a) => [a.payTo, a.amount])).toEqual([
      [PAY_TO, "24600"],
      [PAY_TO_2, "22140"],
    ]);
    const pickEurc = client(
      (reqs) =>
        reqs.find((r) => r.payTo.toLowerCase() === PAY_TO_2.toLowerCase()) ?? (reqs[0] as never),
    );
    const pay = wrapFetchWithPayment(
      (input, init) => Promise.resolve(two.app.request(input as string, init)),
      pickEurc,
    );
    const res = await pay("http://shop.example/paid");
    expect(res.status).toBe(200);
    await vi.waitFor(() => {
      expect(two.events).toHaveLength(1);
    });
    expect(settledData(two)).toMatchObject({
      option_index: 1,
      payment: { amount: { value: "22140" }, payee: `${NETWORK}:${PAY_TO_2}` },
    });
  });
});

describe("8. no path charges the net price to a consumer without a quote", () => {
  const situations: [string, (l: FakeLevyrail) => void][] = [
    ["timeout", (l) => (l.mode.delayMs = 1000)],
    ["5xx", (l) => (l.mode.http = 503)],
    ["unreachable", (l) => (l.mode.unreachable = true)],
    ["pending_validation", (l) => (l.mode.status = "pending_validation")],
    ["needs_review", (l) => (l.mode.status = "needs_review")],
    ["unsupported", (l) => (l.mode.status = "unsupported")],
    ["bad signature", (l) => (l.mode.tamper = true)],
    ["jwks down", (l) => (l.mode.jwksDown = true)],
  ];
  const policies: [string, FallbackPolicy | null][] = [
    ["none", null],
    ["block all", blockAll],
    ["gross", grossPolicy()],
  ];
  for (const [sName, apply] of situations) {
    for (const [pName, policy] of policies) {
      it(`${sName} × ${pName}`, async () => {
        const x = await harness({ policy });
        apply(x.levyrail);
        const res = await x.get();
        if (res.status === 503) return;
        expect(res.status).toBe(402);
        const pr = required(res);
        for (const a of pr.accepts) expect(BigInt(a.amount)).toBeGreaterThan(20000n);
        const safety = sName === "bad signature" || sName === "jwks down";
        expect(safety).toBe(false); // safety cases never fall back
      });
    }
  }
});
