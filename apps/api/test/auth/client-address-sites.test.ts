// ADR-005 §13: EVERY site that counts a client address uses the configured source, not only the per-IP
// middleware. One table: for each site the request reaches the place where the address is read, with
// `LEVYRAIL_CLIENT_ADDRESS_SOURCE=forwarder` and a right secret that names a value that is no address; the
// source refuses (`503` family), the chain would not. A site that loses its source (a dropped optional
// `clientAddress`) counts the chain again and answers something else, so this test goes red. A second table
// proves the probe's `counted_tag` and a limited site with two visitors. Two tenants: N/A (every request is
// refused or counted before any tenant row is read); two visitors A and B stand for two clients behind one proxy.
import { PlanReservationRequest } from "@levyrail/contracts/api";
import type { Db } from "@levyrail/db";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FORWARDER_HEADER,
  FORWARDED_ADDRESS_HEADER,
  forwarderSource,
} from "../../src/auth/client-address.js";
import { FakeEmailSender } from "../../src/auth/email-sender.js";
import { fakeHumanCheck } from "../../src/auth/human-check.js";
import { OAUTH_COOKIE } from "../../src/auth/oauth-login.js";
import type { ActiveSession } from "../../src/routes/person-session.js";
import { registerClientRoutes } from "../../src/routes/clients.js";
import { woocommerceLimits } from "../../src/woocommerce-connect/limits.js";
import { createApp } from "../../src/index.js";
import { PEPPER, setupActions } from "../actions-harness.js";

// The client routes check the session before they read the address; the session itself is not what is
// tested here, so it is a fixed person.
vi.mock("../../src/routes/person-session.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/routes/person-session.js")>();
  return {
    ...real,
    signedInPerson: () =>
      Promise.resolve({
        sessionId: "00000000-0000-4000-8000-000000000001",
        orgId: "00000000-0000-4000-8000-000000000002",
        personId: "00000000-0000-4000-8000-000000000003",
        csrf: "x",
      } as unknown as ActiveSession),
  };
});

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

const SECRET = "forward-canary-".padEnd(40, "f");
const KEY = "k".repeat(40);
const SESSION = "s".repeat(40);
const source = forwarderSource(SECRET);
const BAD = { [FORWARDER_HEADER]: SECRET, [FORWARDED_ADDRESS_HEADER]: "not-an-address" };

const build = (db: Db, clientAddress: typeof source | undefined, logged: string[] = []) => {
  const logger = { error: (m: string) => logged.push(m) };
  const ca = clientAddress === undefined ? {} : { clientAddress };
  return createApp({
    db,
    apiKey: { pepper: PEPPER },
    session: { sessionSecret: SESSION },
    logger,
    rateLimit: {
      ipHashKey: KEY,
      ipPerMinute: 10_000,
      publicIpPerMinute: 10_000,
      trustedProxyHops: 1,
      logger,
    },
    auth: {
      authDb: db,
      limitDb: db,
      humanCheck: fakeHumanCheck(),
      emailSender: new FakeEmailSender(),
      ipHashKey: KEY,
      appOrigin: "https://app.example.com",
      trustedProxyHops: 1,
      logger,
      verify: { signupsPerIpDay: 5, freeBudgetMicros: 5_000_000n, signInCode: true },
      ...ca,
    },
    oauthLogin: { providers: { github: { clientId: "id", clientSecret: "c".repeat(40) } } },
    planReservations: {
      db,
      humanCheck: fakeHumanCheck(),
      appOrigin: "https://app.example.com",
      ipHashKey: KEY,
      trustedProxyHops: 1,
      logger,
      ...ca,
    },
  });
};

const json = (body: unknown) => ({
  method: "POST",
  headers: { "Content-Type": "application/json", "X-Forwarded-For": "10.0.0.9", ...BAD },
  body: JSON.stringify(body),
});
const state = "a".repeat(43);
const SITES: [string, string, () => RequestInit, number][] = [
  [
    "magic-link request",
    "/v1/auth/magic-link",
    () => json({ email: "a@example.com", turnstile_token: "fake-human-token" }),
    503,
  ],
  ["link verify", "/v1/auth/magic-link/verify", () => json({ token: "t".repeat(43) }), 503],
  [
    "code verify",
    "/v1/auth/sign-in-code/verify",
    () => json({ email: "a@example.com", code: "123456" }),
    503,
  ],
  [
    "oauth start",
    "/v1/auth/oauth/github/start",
    () => ({
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Forwarded-For": "10.0.0.9",
        ...BAD,
      },
      body: "turnstile_token=fake-human-token",
    }),
    503,
  ],
  [
    "plan reservation",
    "/public/plan-reservations",
    () =>
      json({
        email: "a@example.com",
        plan: PlanReservationRequest.shape.plan.options[0],
        clients: 1,
        consent: true,
        consent_text_version: PlanReservationRequest.shape.consent_text_version.options[0],
        human_check: "fake-human-token",
      }),
    503,
  ],
];

const clientsApp = (clientAddress: typeof source | undefined) => {
  const app = new Hono();
  const never = () => Promise.reject(new Error("not reached"));
  registerClientRoutes(
    app as never,
    {
      db: t.db,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SESSION },
      rateLimit: {
        ipHashKey: KEY,
        trustedProxyHops: 1,
        ...(clientAddress === undefined ? {} : { clientAddress }),
      },
      auth: { verify: { signupsPerIpDay: 5, freeBudgetMicros: 5_000_000n } },
    } as never,
    { list: never, add: never, switch: never },
  );
  return app;
};

describe("every counting site uses the configured source", () => {
  it.each(SITES)("%s: the forwarder's refusal reaches it", async (_name, path, init, status) => {
    const app = build(t.db, source);
    const res = await app.request(path, init());
    expect(res.status).toBe(status);
    // The same request without the source (the chain) goes on: it is not the 503 of the refusal.
    const chain = await build(t.db, undefined).request(path, init());
    expect(chain.status, "the chain does not refuse this request").not.toBe(503);
  });

  it("client switch: the forwarder's refusal reaches it, the chain does not refuse", async () => {
    const init = () => json({ client_id: "00000000-0000-4000-8000-000000000009" });
    expect((await clientsApp(source).request("/v1/session/client", init())).status).toBe(503);
    const chain = await Promise.resolve(
      clientsApp(undefined).request("/v1/session/client", init()),
    ).catch(() => null);
    expect(chain === null || chain.status !== 503).toBe(true);
  });

  it("oauth callback: the refusal is the redirect with provider_unavailable", async () => {
    const init = () => ({
      headers: {
        "X-Forwarded-For": "10.0.0.9",
        Cookie: `${OAUTH_COOKIE}=${state}`,
        ...BAD,
      },
    });
    const path = `/v1/auth/oauth/github/callback?code=abc&state=${state}`;
    const res = await build(t.db, source).request(path, init());
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toMatch(/error=provider_unavailable/);
    const chain = await build(t.db, undefined).request(path, init());
    expect(chain.headers.get("Location")).not.toMatch(/error=provider_unavailable/);
  });

  it("woocommerce callback limit: refuses with the forwarder's 503, the chain goes on", async () => {
    const run = async (clientAddress: typeof source | undefined) => {
      const app = new Hono();
      const limits = woocommerceLimits(t.db, {
        ipHashKey: KEY,
        trustedProxyHops: 1,
        ...(clientAddress === undefined ? {} : { clientAddress }),
      });
      app.post("/cb", limits.callback, (c) => c.text("reached"));
      return app.request("/cb", {
        method: "POST",
        headers: { "X-Forwarded-For": "10.0.0.9", ...BAD },
      });
    };
    expect((await run(source)).status).toBe(503);
    expect(await (await run(undefined)).text()).toBe("reached");
  });

  it("the diagnostic probe's counted_tag is the address the limits count", async () => {
    const E2E = "e2e-canary-".padEnd(40, "e");
    const probe = async (clientAddress: typeof source | undefined, address: string) => {
      const app = createApp({
        db: t.db,
        apiKey: { pepper: PEPPER },
        clientAddressDiag: { secret: E2E },
        rateLimit: {
          ipHashKey: KEY,
          trustedProxyHops: 1,
          ...(clientAddress === undefined ? {} : { clientAddress }),
        },
      });
      const res = await app.request("/public/diag/client-address", {
        headers: {
          Authorization: `Bearer ${E2E}`,
          "X-Forwarded-For": "10.0.0.9",
          [FORWARDER_HEADER]: SECRET,
          [FORWARDED_ADDRESS_HEADER]: address,
        },
      });
      return ((await res.json()) as { counted_tag: string | null }).counted_tag;
    };
    const a = await probe(source, "198.51.100.7");
    const b = await probe(source, "203.0.113.9");
    const chainA = await probe(undefined, "198.51.100.7");
    const chainB = await probe(undefined, "203.0.113.9");
    expect(a).not.toBeNull();
    expect(a).not.toBe(b); // two visitors, two counted addresses
    expect(chainA).toBe(chainB); // the chain cannot tell them apart
    expect(a).not.toBe(chainA);
    // The front named no address: the per-IP middleware refuses before the probe answers.
    expect(await probe(source, "not-an-address")).toBeUndefined();
  });
});
