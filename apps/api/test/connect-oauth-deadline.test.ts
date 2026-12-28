// F16-55 (round 6): a provider that never answers ends the connector callback in the redirect to
// the connections page with `error=provider_unavailable` after the exchange deadline (the exchange
// and the key check count together), not in the request's own 503. Fake flow store and fetch; no
// database. Two tenants: not applicable (the flow is read, the grant never comes).
import type { FetchLike } from "@levyrail/oauth-core";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/auth.js";
import { type ConnectOAuthDeps, registerConnectOAuthRoutes } from "../src/routes/connect-oauth.js";

const ORIGIN = "https://app.levyrail.test";
const STATE = "c".repeat(43);

describe("the connector callback has one deadline for the exchange and the key check (F16-55)", () => {
  it("a Notion that never answers: 303 to the connections page, provider_unavailable", async () => {
    const hang: FetchLike = () => new Promise<never>(() => undefined);
    const connect = {
      providers: { notion: { clientId: "notion-client-id", clientSecret: "notion-secret-0123" } },
      flows: {
        hasLiveAccount: () => Promise.resolve(false),
        begin: () => Promise.resolve("begun"),
        find: () => Promise.resolve({ orgId: "org-a", host: null }),
        complete: () => Promise.reject(new Error("not reached")),
      },
      fetch: hang,
      appOrigin: ORIGIN,
      signedIn: () => Promise.reject(new Error("not reached")),
      key: {} as never,
      get: () => new Promise<never>(() => undefined),
      exchangeDeadlineMs: 300,
    } as unknown as ConnectOAuthDeps;
    const app = new Hono<Env>();
    registerConnectOAuthRoutes(app, connect);
    const started = Date.now();
    const r = await app.request(`/v1/connectors/oauth/notion/callback?code=c1&state=${STATE}`, {
      headers: { Cookie: `__Host-levyrail_oauth=${STATE}` },
    });
    expect(r.status).toBe(303);
    expect(r.headers.get("Location")).toBe(`${ORIGIN}/connections?error=provider_unavailable`);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(Date.now() - started).toBeLessThan(1_500);
  }, 5_000);

  it("a key check that hangs after the grant is logged as the key check, once, and nothing is stored", async () => {
    const logged: string[] = [];
    const granted: FetchLike = () =>
      Promise.resolve({
        status: 200,
        text: () =>
          Promise.resolve(
            JSON.stringify({ access_token: "secret_tokenvalue", refresh_token: null }),
          ),
      });
    const connect = {
      providers: { notion: { clientId: "notion-client-id", clientSecret: "notion-secret-0123" } },
      flows: {
        hasLiveAccount: () => Promise.resolve(false),
        begin: () => Promise.resolve("begun"),
        find: () => Promise.resolve({ orgId: "org-a", host: null }),
        complete: () => Promise.reject(new Error("not reached")),
      },
      fetch: granted,
      appOrigin: ORIGIN,
      signedIn: () => Promise.reject(new Error("not reached")),
      key: {} as never,
      get: () => new Promise<never>(() => undefined),
      logger: { error: (m: string) => logged.push(m) },
      exchangeDeadlineMs: 300,
    } as unknown as ConnectOAuthDeps;
    const app = new Hono<Env>();
    registerConnectOAuthRoutes(app, connect);
    const r = await app.request(`/v1/connectors/oauth/notion/callback?code=c1&state=${STATE}`, {
      headers: { Cookie: `__Host-levyrail_oauth=${STATE}` },
    });
    expect(r.headers.get("Location")).toBe(`${ORIGIN}/connections?error=provider_unavailable`);
    expect(logged).toEqual([
      "connect callback failed: provider=notion reason=key_check_unavailable",
    ]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(logged).toHaveLength(1);
    expect(logged.join(" ")).not.toContain("secret_tokenvalue");
  }, 5_000);
});
