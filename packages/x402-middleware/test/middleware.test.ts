import type { AddressInfo } from "node:net";
import express from "express";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type SignedDelivery, type X402Event, attachLevyrail } from "../src/index.js";
import { paymentMiddleware as expressMiddleware } from "../src/express.js";
import { paymentMiddleware as honoMiddleware } from "../src/hono.js";
import {
  FakeFacilitator,
  NETWORK,
  NONCE,
  PAYER,
  PAY_TO,
  ROUTES,
  TX,
  USDC_BASE,
  makeServer,
  paymentHeader,
} from "./fake.js";

const SECRET = "test-secret";
const NOW = new Date("2027-03-04T10:15:00.000Z");
const BUYER_HEADERS = {
  "CF-IPCountry": "DE",
  "X-Forwarded-For": "203.0.113.7",
  "X-Real-IP": "203.0.113.7",
  "X-Buyer-Country": "de",
  "X-Buyer-Tax-Id": "DE123456789",
};

interface Harness {
  get: (headers?: Record<string, string>) => Promise<Response>;
  sent: { delivery: SignedDelivery; event: X402Event }[];
  facilitator: FakeFacilitator;
  flush: () => Promise<void>;
  pending: () => number;
  warnings: string[];
  close: () => Promise<void>;
}

type Send = (d: SignedDelivery, e: X402Event) => Promise<void>;

function options(sent: Harness["sent"], warnings: string[], send?: Send) {
  return {
    secret: SECRET,
    now: () => NOW,
    retryBaseMs: 60_000,
    logger: { warn: (m: string) => void warnings.push(m) },
    send:
      send ??
      ((delivery: SignedDelivery, event: X402Event) => {
        sent.push({ delivery, event });
        return Promise.resolve();
      }),
  };
}

async function expressHarness(send?: Send): Promise<Harness> {
  const facilitator = new FakeFacilitator();
  const server = makeServer(facilitator);
  const sent: Harness["sent"] = [];
  const warnings: string[] = [];
  const opts = options(sent, warnings, send);
  const reporter = attachLevyrail(server, opts);
  const app = express();
  app.use(expressMiddleware(ROUTES, server, opts, undefined, undefined, true));
  app.get("/paid", (_req, res) => {
    res.json({ data: "secret content" });
  });
  const http = app.listen(0);
  await new Promise((r) => http.once("listening", r));
  const base = `http://127.0.0.1:${String((http.address() as AddressInfo).port)}`;
  return {
    get: (headers = {}) => fetch(`${base}/paid?q=private`, { headers }),
    sent,
    facilitator,
    warnings,
    flush: () => reporter.flush(),
    pending: () => reporter.pending,
    close: () =>
      new Promise((r) =>
        http.close(() => {
          r(undefined);
        }),
      ),
  };
}

async function honoHarness(send?: Send): Promise<Harness> {
  const facilitator = new FakeFacilitator();
  const server = makeServer(facilitator);
  const sent: Harness["sent"] = [];
  const warnings: string[] = [];
  const opts = options(sent, warnings, send);
  const reporter = attachLevyrail(server, opts);
  const app = new Hono();
  app.use(honoMiddleware(ROUTES, server, opts));
  app.get("/paid", (c) => c.json({ data: "secret content" }));
  await Promise.resolve();
  return {
    get: async (headers = {}) => app.request("http://shop.example/paid?q=private", { headers }),
    sent,
    facilitator,
    warnings,
    flush: () => reporter.flush(),
    pending: () => reporter.pending,
    close: () => Promise.resolve(),
  };
}

async function pay(h: Harness, extra: Record<string, string> = {}): Promise<Response> {
  const unpaid = await h.get();
  expect(unpaid.status).toBe(402);
  const required = unpaid.headers.get("PAYMENT-REQUIRED");
  if (required === null) throw new Error("no PAYMENT-REQUIRED header");
  return h.get({ "PAYMENT-SIGNATURE": paymentHeader(required), ...extra });
}

let open: Harness | undefined;
afterEach(async () => {
  await open?.close();
  open = undefined;
});

describe.each([
  ["Express", expressHarness],
  ["Hono", honoHarness],
])("%s", (_name, make) => {
  it("records exactly one event for a settled payment, amount as a string", async () => {
    const h = (open = await make());
    const res = await pay(h, BUYER_HEADERS);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: "secret content" });
    expect(res.headers.get("PAYMENT-RESPONSE")).not.toBeNull();
    await vi.waitFor(() => {
      expect(h.sent).toHaveLength(1);
    });
    await h.flush();
    expect(h.sent).toHaveLength(1);
    const { event, delivery } = h.sent[0] ?? expect.fail("no event");
    expect(event).toEqual({
      schema: "levyrail.x402.v1",
      x402_version: 2,
      settled_at: "2027-03-04T10:15:00.000Z",
      phase: "after-handler",
      requirements: {
        scheme: "exact",
        network: NETWORK,
        asset: USDC_BASE,
        amount: "10000",
        pay_to: PAY_TO,
        resource: event.requirements.resource,
      },
      settlement: { transaction: TX, network: NETWORK, amount: "10000" },
      payer: PAYER,
      nonce: NONCE,
      evidence: { ip_country: "DE", declared_country: "DE", declared_tax_id: "DE123456789" },
    });
    expect(event.requirements.resource).toMatch(/^http:\/\/[^?]+\/paid$/);
    expect(typeof event.requirements.amount).toBe("string");
    expect(JSON.parse(delivery.body)).toEqual(event);
    // 2. Never the full IP address, never the query string or content.
    expect(delivery.body).not.toContain("203.0.113");
    expect(delivery.body).not.toContain("private");
    expect(delivery.body).not.toContain("secret content");
  });

  it("records nothing when settlement fails", async () => {
    const h = (open = await make());
    h.facilitator.settleOk = false;
    const res = await pay(h);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(h.facilitator.settles).toBe(1);
    await h.flush();
    expect(h.sent).toHaveLength(0);
  });

  it("records nothing when verification fails (no settlement)", async () => {
    const h = (open = await make());
    h.facilitator.verifyOk = false;
    const res = await pay(h);
    expect(res.status).toBe(402);
    await h.flush();
    expect(h.facilitator.settles).toBe(0);
    expect(h.sent).toHaveLength(0);
  });

  it("answers the buyer normally when the Levyrail endpoint fails; the event waits for retry", async () => {
    let fail = true;
    const delivered: X402Event[] = [];
    const h = (open = await make((_d, e) => {
      if (fail) return Promise.reject(new Error("HTTP 503"));
      delivered.push(e);
      return Promise.resolve();
    }));
    const res = await pay(h);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: "secret content" });
    await vi.waitFor(() => {
      expect(h.pending()).toBe(1);
    });
    expect(h.warnings.join("\n")).toMatch(/delivery of 0x1234.* failed; will retry/);
    fail = false;
    await h.flush();
    expect(h.pending()).toBe(0);
    expect(delivered.map((e) => e.settlement.transaction)).toEqual([TX]);
  });

  it("does not delay the response for a slow getCountry or sender", async () => {
    const facilitator = new FakeFacilitator();
    const never = new Promise<never>(() => undefined);
    const server = makeServer(facilitator);
    const opts = { secret: SECRET, send: () => never, getCountry: () => never };
    const app = new Hono();
    app.use(honoMiddleware(ROUTES, server, opts));
    app.get("/paid", (c) => c.json({ ok: true }));
    const h: Harness = {
      get: async (headers = {}) => app.request("http://shop.example/paid", { headers }),
      sent: [],
      facilitator,
      warnings: [],
      flush: () => Promise.resolve(),
      pending: () => 0,
      close: () => Promise.resolve(),
    };
    expect((await pay(h)).status).toBe(200);
  });
});

describe("getCountry", () => {
  it("receives the framework request and only its ISO country is kept", async () => {
    const facilitator = new FakeFacilitator();
    const server = makeServer(facilitator);
    const sent: X402Event[] = [];
    const seen: string[] = [];
    const app = express();
    app.use(
      expressMiddleware(ROUTES, server, {
        secret: SECRET,
        send: (_d, e) => {
          sent.push(e);
          return Promise.resolve();
        },
        getCountry: (req) => {
          seen.push(req.path);
          return req.header("X-Geo") ?? null;
        },
      }),
    );
    app.get("/paid", (_req, res) => {
      res.json({});
    });
    const http = app.listen(0);
    await new Promise((r) => http.once("listening", r));
    const base = `http://127.0.0.1:${String((http.address() as AddressInfo).port)}`;
    const h: Harness = {
      get: (headers = {}) => fetch(`${base}/paid`, { headers }),
      sent: [],
      facilitator,
      warnings: [],
      flush: () => Promise.resolve(),
      pending: () => 0,
      close: () =>
        new Promise((r) =>
          http.close(() => {
            r(undefined);
          }),
        ),
    };
    open = h;
    await pay(h, { "X-Geo": "fr", "CF-IPCountry": "DE", "X-Buyer-Country": "XX" });
    await vi.waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    expect(seen).toContain("/paid");
    expect(sent[0]?.evidence).toEqual({
      ip_country: "FR",
      declared_country: null,
      declared_tax_id: null,
    });
  });
});
