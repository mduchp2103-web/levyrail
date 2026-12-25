// ADR-011 §2.5 and §5 test 8 (api-spec §6.6b; F1b §5): the connect buttons' routes on a fake flow
// store (no database), a fake session gate and fake providers behind the injected `fetch` and
// `get`, which record every request. Two orgs (A, B), each with its own user, session and shop.
import { createHmac, randomBytes } from "node:crypto";
import type { KeyCheckAnswer } from "@levyrail/connectors-verified";
import { type ConnectorKey, openConnectorSecret } from "@levyrail/db";
import type { FetchLike } from "@levyrail/oauth-core";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/auth.js";
import {
  type ConnectFlowStore,
  type ConnectOAuthDeps,
  registerConnectOAuthRoutes,
} from "../src/routes/connect-oauth.js";
import type { ConnectProvider } from "../src/routes/connect-providers.js";
import type { ActiveSession } from "../src/routes/signed-in.js";

const KEY: ConnectorKey = { id: "k1", key: randomBytes(32) };
const ORIGIN = "https://app.levyrail.test";
const CLIENTS = {
  notion: { clientId: "notion-client", clientSecret: "notion-secret-0123456789" },
  shopify: { clientId: "shopify-client", clientSecret: "shopify-secret-0123456789" },
};
const TOKEN = "ntn_GRANTEDtoken0123456789";
const A = { org: "org-a", user: "user-a", session: "sess-a", shop: "acme.myshopify.com" };
const B = { org: "org-b", user: "user-b", session: "sess-b", shop: "bravo.myshopify.com" };
type Tenant = typeof A;

type Flow = Parameters<ConnectFlowStore["begin"]>[1] & { orgId: string; consumed: boolean };
type Stored = Parameters<ConnectFlowStore["complete"]>[0];

let flows = new Map<string, Flow>();
let accounts: Stored[] = [];
let revoked = new Set<string>();
let fetched: { url: string; method: string }[] = [];
let asked: { host: string; path: string }[] = [];
let grant: Record<string, unknown> = {};
let tokenStatus = 200;
let scopes: KeyCheckAnswer = "unavailable";
let logged: unknown[] = [];
let beginAnswer: "begun" | "not_allowed" = "begun";
let findThrows = false;

/** A fake of C1's functions with their stated meaning (packages/db/src/auth/oauth-connect.ts). */
const store: ConnectFlowStore = {
  hasLiveAccount: (orgId, provider) =>
    Promise.resolve(accounts.some((x) => x.orgId === orgId && x.provider === provider)),
  begin: (orgId, f) => {
    if (beginAnswer === "not_allowed") return Promise.resolve("not_allowed");
    flows.set(f.stateHash, { ...f, orgId, consumed: false });
    return Promise.resolve("begun");
  },
  find: (hash, provider) => {
    if (findThrows) return Promise.reject(new Error(`db down ${TOKEN}`));
    const f = flows.get(hash);
    const live = f !== undefined && !f.consumed && f.provider === provider;
    return Promise.resolve(live ? { orgId: f.orgId, host: f.host } : null);
  },
  complete: (input) => {
    const f = flows.get(input.stateHash);
    if (f === undefined || f.consumed || f.provider !== input.provider)
      return Promise.resolve("flow_invalid");
    if (f.orgId !== input.orgId || f.host !== input.host) throw new Error("not the flow's");
    f.consumed = true;
    if (revoked.has(f.sessionId)) return Promise.resolve("not_allowed");
    if (accounts.some((x) => x.orgId === f.orgId && x.provider === f.provider))
      return Promise.resolve("connector_exists");
    accounts.push({ ...input, orgId: f.orgId });
    return Promise.resolve("connected");
  },
};
const fetch: FetchLike = (url, init) => {
  fetched.push({ url, method: init.method });
  return Promise.resolve({
    status: tokenStatus,
    text: () => Promise.resolve(JSON.stringify(grant)),
  });
};
/** The session gate's fake: `Cookie: sid=<session>` is that tenant's live session. */
const signedIn: ConnectOAuthDeps["signedIn"] = (c) => {
  const t = [A, B].find((x) => (c.req.header("Cookie") ?? "").includes(`sid=${x.session}`));
  if (t === undefined) return Promise.resolve(new Response(null, { status: 401 }));
  return Promise.resolve({
    kind: "active",
    sessionId: t.session,
    secretHash: "h",
    session: { orgId: t.org, userId: t.user, role: "owner" },
  } as ActiveSession);
};
const make = (over: Partial<ConnectOAuthDeps> = {}) => {
  const app = new Hono<Env>();
  registerConnectOAuthRoutes(app, {
    providers: CLIENTS,
    flows: store,
    fetch,
    appOrigin: ORIGIN,
    signedIn,
    key: KEY,
    get: (host, path) => {
      asked.push({ host, path });
      return Promise.resolve(scopes);
    },
    logger: { error: (...a: unknown[]) => void logged.push(a) },
    ...over,
  });
  return app;
};
let app = make();

beforeEach(() => {
  flows = new Map();
  accounts = [];
  revoked = new Set();
  fetched = [];
  asked = [];
  grant = { access_token: TOKEN };
  tokenStatus = 200;
  scopes = { status: 200, body: { type: "bot" } };
  logged = [];
  beginAnswer = "begun";
  findThrows = false;
  app = make();
});

const start = (t: Tenant, provider: string, body?: unknown, on = app) =>
  on.request(`/v1/connectors/oauth/${provider}/start`, {
    method: "POST",
    headers: { Cookie: `sid=${t.session}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
/** Starts a flow; answers its state, the binding cookie of that browser and the consent page. */
const begun = async (t: Tenant, provider: ConnectProvider, body?: unknown) => {
  const r = await start(t, provider, body);
  expect(r.status).toBe(200);
  const { authorize_url } = (await r.json()) as { authorize_url: string };
  const state = new URL(authorize_url).searchParams.get("state") ?? "";
  const cookie = (r.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";
  expect(cookie).toBe(`__Host-levyrail_oauth=${state}`);
  return { state, cookie, authorize_url };
};
const shopifyQuery = (q: Record<string, string>, secret = CLIENTS.shopify.clientSecret) => {
  const params = new URLSearchParams(q);
  const msg = [...params.keys()]
    .sort()
    .map((k) => `${k}=${params.get(k) ?? ""}`)
    .join("&");
  params.set("hmac", createHmac("sha256", secret).update(msg).digest("hex"));
  return params;
};
const callback = async (provider: string, query: URLSearchParams, cookie: string | null) => {
  const r = await app.request(`/v1/connectors/oauth/${provider}/callback?${query.toString()}`, {
    headers: cookie === null ? {} : { Cookie: cookie },
  });
  expect(r.status).toBe(303);
  // Every answer clears the binding cookie and lands on the configured origin.
  expect(r.headers.get("Set-Cookie")).toMatch(/^__Host-levyrail_oauth=; Path=\/; Max-Age=0;/);
  const at = r.headers.get("Location") ?? "";
  expect(at.startsWith(`${ORIGIN}/connections?`)).toBe(true);
  return at.slice(ORIGIN.length);
};
const notion = (state: string, cookie: string | null) =>
  callback("notion", new URLSearchParams({ code: "c1", state }), cookie);

describe("connect buttons (ADR-011 §2.5, fake flow store)", () => {
  it("Notion: the flow is the session's org; the token is sealed for A only", async () => {
    const { state, cookie, authorize_url } = await begun(A, "notion");
    const u = new URL(authorize_url);
    expect(u.origin + u.pathname).toBe("https://api.notion.com/v1/oauth/authorize");
    expect(Object.fromEntries(u.searchParams)).toEqual({
      client_id: "notion-client",
      response_type: "code",
      owner: "user",
      redirect_uri: `${ORIGIN}/v1/connectors/oauth/notion/callback`, // configured, never Host
      state,
    });
    // Only the hash of the state is stored, with the session's org, user and session.
    expect([...flows.keys()]).not.toContain(state);
    expect([...flows.values()]).toMatchObject([
      { orgId: A.org, userId: A.user, sessionId: A.session, host: null },
    ]);
    expect(await notion(state, cookie)).toBe("/connections?connected=notion");
    expect(fetched).toEqual([{ method: "POST", url: "https://api.notion.com/v1/oauth/token" }]);
    expect(asked).toEqual([{ host: "api.notion.com", path: "/v1/users/me" }]);
    expect(accounts).toMatchObject([
      { orgId: A.org, provider: "notion", label: "Notion", host: null, readScopes: null },
    ]);
    const [acct] = accounts;
    if (acct === undefined) throw new Error("stored");
    const bind = (orgId: string) => ({
      orgId,
      accountId: acct.accountId,
      provider: "notion" as const,
      host: null,
    });
    expect(openConnectorSecret(KEY, bind(A.org), acct.sealed)).toBe(TOKEN);
    expect(openConnectorSecret(KEY, bind(B.org), acct.sealed)).toBeNull();
    expect(JSON.stringify(logged)).not.toContain(TOKEN);
  });

  it("A's flow in B's browser, with no or a bad cookie, or a second time: nothing stored", async () => {
    const flowA = await begun(A, "notion");
    const flowB = await begun(B, "notion");
    for (const cookie of [flowB.cookie, null, "__Host-levyrail_oauth=short"])
      expect(await notion(flowA.state, cookie)).toBe("/connections?error=oauth_failed");
    expect(fetched).toEqual([]); // refused before any call to the provider
    expect(accounts).toEqual([]);
    expect(await notion(flowA.state, flowA.cookie)).toBe("/connections?connected=notion");
    fetched = [];
    expect(await notion(flowA.state, flowA.cookie)).toBe("/connections?error=oauth_failed");
    expect(fetched).toEqual([]);
    expect(accounts.map((x) => x.orgId)).toEqual([A.org]);
  });

  it("the flow's session revoked before the callback, or the store failing: nothing", async () => {
    let f = await begun(A, "notion");
    revoked.add(A.session);
    expect(await notion(f.state, f.cookie)).toBe("/connections?error=oauth_failed");
    f = await begun(B, "notion");
    findThrows = true;
    expect(await notion(f.state, f.cookie)).toBe("/connections?error=oauth_failed");
    expect(accounts).toEqual([]);
    expect(logged).toEqual([
      ["connect callback failed: provider=notion reason=not_allowed"],
      ["connect callback: database error"],
    ]);
  });

  it("denied, a refused code, a provider down, an expiring grant: the closed codes", async () => {
    let f = await begun(A, "notion");
    const denied = new URLSearchParams({ error: "access_denied", state: f.state });
    expect(await callback("notion", denied, f.cookie)).toBe("/connections?error=oauth_denied");
    for (const [status, extra, code] of [
      [400, {}, "oauth_failed"],
      [503, {}, "provider_unavailable"],
      [200, { refresh_token: 5 }, "oauth_failed"],
      [200, { expires_in: 3600 }, "oauth_failed"],
    ] as const) {
      tokenStatus = status;
      grant = { access_token: TOKEN, ...extra };
      f = await begun(A, "notion");
      expect(await notion(f.state, f.cookie)).toBe(`/connections?error=${code}`);
    }
    expect(asked).toEqual([]);
    scopes = { status: 401, body: null };
    tokenStatus = 200;
    grant = { access_token: TOKEN };
    f = await begun(A, "notion");
    expect(await notion(f.state, f.cookie)).toBe("/connections?error=credential_refused");
    expect(accounts).toEqual([]);
  });

  it("Shopify: the flow's shop, a good HMAC, a read-only grant; its read scopes are stored", async () => {
    grant = { access_token: "shpat_GRANTED0123456789", scope: "read_orders" };
    const f = await begun(A, "shopify", { shop: A.shop });
    const u = new URL(f.authorize_url);
    expect(u.origin + u.pathname).toBe(`https://${A.shop}/admin/oauth/authorize`);
    expect(u.searchParams.get("scope")).toBe("read_orders");
    const q = (shop: string, secret?: string) =>
      shopifyQuery({ code: "c", shop, state: f.state }, secret);
    // B's shop, a bad HMAC: refused before the exchange
    expect(await callback("shopify", q(B.shop), f.cookie)).toBe("/connections?error=oauth_failed");
    expect(await callback("shopify", q(A.shop, "wrong"), f.cookie)).toBe(
      "/connections?error=oauth_failed",
    );
    expect(fetched).toEqual([]);
    scopes = { status: 200, body: { access_scopes: [{ handle: "write_orders" }] } };
    expect(await callback("shopify", q(A.shop), f.cookie)).toBe("/connections?error=scope_refused");
    expect(accounts).toEqual([]);
    const g = await begun(B, "shopify", { shop: B.shop });
    scopes = { status: 200, body: { access_scopes: [{ handle: "read_orders" }] } };
    fetched = [];
    const ok = shopifyQuery({ code: "c", shop: B.shop, state: g.state });
    expect(await callback("shopify", ok, g.cookie)).toBe("/connections?connected=shopify");
    expect(fetched.map((x) => x.url)).toEqual([`https://${B.shop}/admin/oauth/access_token`]);
    expect(asked.at(-1)).toEqual({ host: B.shop, path: "/admin/oauth/access_scopes.json" });
    expect(accounts).toMatchObject([
      { orgId: B.org, host: B.shop, label: B.shop, readScopes: ["read_orders"] },
    ]);
  });

  it("start: off or unknown is 404; shop is Shopify's; a live account 409; no key 503", async () => {
    expect((await start(A, "stripe")).status).toBe(404);
    const off = make({ providers: { notion: CLIENTS.notion } });
    expect((await start(A, "shopify", { shop: A.shop }, off)).status).toBe(404);
    expect((await start(A, "shopify")).status).toBe(400);
    expect((await start(A, "notion", { shop: A.shop })).status).toBe(400);
    expect((await start(A, "shopify", { shop: "acme.example.com" })).status).toBe(400);
    expect((await start(A, "notion", { org_id: B.org })).status).toBe(400);
    expect((await start(A, "notion", undefined, make({ key: null }))).status).toBe(503);
    const f = await begun(A, "notion");
    await notion(f.state, f.cookie);
    expect((await start(A, "notion")).status).toBe(409);
    expect((await start(B, "notion")).status).toBe(200); // B is not A's account
    expect(flows.size).toBe(2);
  });

  it("start: the gate's refusal, or a flow the store will not begin, opens nothing", async () => {
    const r = await start({ ...A, session: "none" }, "notion");
    expect(r.status).toBe(401);
    beginAnswer = "not_allowed";
    const locked = await start(A, "notion");
    expect(locked.status).toBe(403);
    expect(((await locked.json()) as { code: string }).code).toBe("account_locked");
    expect(locked.headers.get("Set-Cookie")).toBeNull();
    expect(flows.size).toBe(0);
  });
});
