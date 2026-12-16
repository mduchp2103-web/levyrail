// ADR-022 §4 (C9 carried nit on the reservation route): the route is reached through `createApp` and
// `main()`, not only through its own register function. No database: the route is refused before it
// would use one. What is proved: `createApp` registers the route only when it is given its settings;
// a closed role gate answers first; `main()` wires the route off by default (503, nothing configured),
// and, switched on with a Turnstile secret, a human check that accepts a token for the
// `plan_reservation` action and refuses one for `magic_link`.
import type { Db } from "@levyrail/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/index.js";

const seen: Record<string, unknown>[] = [];
vi.mock("../src/app.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/app.js")>();
  return {
    ...real,
    createApp: (deps: Record<string, unknown>) => {
      seen.push(deps);
      return real.createApp(deps as unknown as Parameters<typeof real.createApp>[0]);
    },
  };
});
const { main } = await import("../src/main.js");

const env = {
  LEVYRAIL_ENV: "development",
  DATABASE_URL: "postgres://runtime:pw-canary-77@127.0.0.1:1/none",
  LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
  LEVYRAIL_SESSION_SECRET: "session-canary-".padEnd(40, "s"),
  LEVYRAIL_IP_HASH_KEY: "iphash-canary-".padEnd(40, "i"),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "0",
  LEVYRAIL_SIGNUPS_ENABLED: "false",
  PORT: "0",
};
afterEach(() => {
  seen.length = 0;
  vi.unstubAllGlobals();
});

const URL_ = "/public/plan-reservations";
const post = (a: { request: (u: string, i: RequestInit) => Response | Promise<Response> }) =>
  a.request(URL_, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });

describe("POST /public/plan-reservations through createApp", () => {
  const base = { db: null as unknown as Db, apiKey: { pepper: "p".repeat(40) } };

  it("is not there unless the app is given the route's settings", async () => {
    expect((await post(createApp(base))).status).toBe(404);
  });

  it("with no human check configured: 503 with Retry-After and no-store, before any database work", async () => {
    const app = createApp({
      ...base,
      planReservations: {
        db: base.db,
        humanCheck: null,
        appOrigin: null,
        ipHashKey: "k".repeat(32),
      },
    });
    const res = await post(app);
    expect(res.status).toBe(503);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("a closed role gate answers first, with its own Retry-After", async () => {
    const app = createApp({
      ...base,
      roleGate: () => false,
      planReservations: {
        db: base.db,
        humanCheck: null,
        appOrigin: null,
        ipHashKey: "k".repeat(32),
      },
    });
    const res = await post(app);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
  });
});

describe("main() wires the reservation route (ADR-022 §4)", () => {
  const started = async (extra: Record<string, string>) => {
    const api = await main({ ...env, ...extra });
    await api.close();
    expect(seen).toHaveLength(1);
    return (seen[0] ?? {}) as {
      planReservations?: {
        humanCheck: { verify(t: string, ip: string, action?: string): Promise<boolean> } | null;
        appOrigin: string | null;
      };
    };
  };

  it("off by default, even with the origin and the Turnstile secret set: no human check and no origin (the route then answers 503)", async () => {
    const deps = await started({
      LEVYRAIL_APP_ORIGIN: "https://app.example.com",
      LEVYRAIL_TURNSTILE_SECRET: "turnstile-canary-".padEnd(40, "t"),
      LEVYRAIL_HUMAN_CHECK: "turnstile",
    });
    expect(deps.planReservations?.humanCheck).toBeNull();
    expect(deps.planReservations?.appOrigin).toBeNull();
  });

  it("on with a Turnstile secret: a token for plan_reservation passes and one for magic_link does not", async () => {
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", (_url: unknown, init?: RequestInit) => {
      sent.push(Object.fromEntries(new URLSearchParams(init?.body as string)));
      // Cloudflare answers with the action the widget was rendered for
      return Promise.resolve(
        new Response(
          JSON.stringify({
            success: true,
            hostname: "app.example.com",
            action: "plan_reservation",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    });
    const secret = "turnstile-canary-".padEnd(40, "t");
    const deps = await started({
      LEVYRAIL_PLAN_RESERVATIONS: "on",
      LEVYRAIL_APP_ORIGIN: "https://app.example.com",
      LEVYRAIL_TURNSTILE_SECRET: secret,
      LEVYRAIL_HUMAN_CHECK: "turnstile",
    });
    const check = deps.planReservations?.humanCheck;
    expect(check).not.toBeNull();
    expect(deps.planReservations?.appOrigin).toBe("https://app.example.com");
    expect(await check?.verify("tok", "203.0.113.9")).toBe(true); // the default action of the route
    expect(await check?.verify("tok", "203.0.113.9", "magic_link")).toBe(false);
    // the configured secret reaches the check (compared, never printed), with the token and the address
    expect(sent).toHaveLength(2);
    expect(sent[0]?.response).toBe("tok");
    expect(sent[0]?.remoteip).toBe("203.0.113.9");
    expect(sent[0]?.secret === secret).toBe(true);
  });
});
