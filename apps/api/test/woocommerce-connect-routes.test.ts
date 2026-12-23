// The WooCommerce connect routes (docs/connectors/woocommerce.md §5, §9 cases 12 to 14; ADR-011c §2;
// C4's conditions 7833137651) on a fake of the database functions, a fake session gate and two local
// HTTPS stores. Two orgs (A, B). The Postgres adapter and its two-org test come with the wiring PR.
import { sha256Hex } from "@levyrail/oauth-core";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/auth.js";
import type { ActiveSession } from "../src/routes/signed-in.js";
import {
  type WoocommerceRoutesDeps,
  registerWoocommerceConnectRoutes,
} from "../src/woocommerce-connect/routes.js";
import {
  APP,
  FakeStore,
  ORG_A,
  ORG_B,
  SEALING,
  SESSION_A,
  SESSION_B,
  USER_A,
  USER_B,
} from "./woo-fake-store.js";
import { HOST_A, HOST_B, KEY, PROBE, PRODUCTS, Stores, makeCert } from "./woo-store-harness.js";

const USER_V = "0190c0de-0000-7000-8000-0000000000a3";
const SESSION_V = "0190c0de-0000-7000-8000-0000000000a4";
const T = [
  { org: ORG_A, user: USER_A, session: SESSION_A, cookie: "sid=a", role: "admin" },
  { org: ORG_B, user: USER_B, session: SESSION_B, cookie: "sid=b", role: "owner" },
  // A member of org A who may not connect a store.
  { org: ORG_A, user: USER_V, session: SESSION_V, cookie: "sid=v", role: "viewer" },
];
const gate: WoocommerceRoutesDeps["signedIn"] = (c) => {
  const t = T.find((x) => (c.req.header("Cookie") ?? "").includes(x.cookie));
  if (t === undefined) return Promise.resolve(new Response(null, { status: 401 }));
  return Promise.resolve({
    kind: "active",
    sessionId: t.session,
    secretHash: "h",
    session: { orgId: t.org, userId: t.user, role: t.role },
  } as ActiveSession);
};
const BINDING = "__Host-levyrail_oauth";

describe("WooCommerce connect routes", () => {
  let stores: Stores;
  let db: FakeStore;
  let logged: string[];
  let app: Hono<Env>;
  let deps: WoocommerceRoutesDeps;

  beforeAll(async () => {
    const made = makeCert();
    stores = new Stores(made.cert, made.key);
    await stores.start();
  });
  afterAll(() => {
    stores.stop();
  });
  beforeEach(() => {
    stores.reset();
    stores.of(HOST_A).readOnly();
    stores.of(HOST_B).readOnly();
    db = new FakeStore();
    for (const t of T) db.allow(t.org, t.user, t.session);
    logged = [];
    deps = {
      store: db,
      key: SEALING,
      appOrigin: APP,
      network: stores.network(),
      logger: { error: (m) => logged.push(m) },
      signedIn: gate,
      limits: { start: () => Promise.resolve(null), callback: async (_c, next) => next() },
    };
    app = new Hono<Env>();
    registerWoocommerceConnectRoutes(app, deps);
  });

  const sent = (host: string) => stores.of(host).seen.map((s) => `${s.method} ${s.url}`);
  const start = (store: unknown, cookie = "sid=a", extra: Record<string, unknown> = {}) =>
    app.request("/v1/connectors/woocommerce/start", {
      method: "POST",
      headers: { "content-type": "application/json", Cookie: cookie },
      body: JSON.stringify({ store, ...extra }),
    });
  const callback = (body: string) =>
    app.request("/v1/connectors/woocommerce/callback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
  const back = (state: string, query = "success=1", cookie = state, host?: string) =>
    app.request(`/v1/connectors/woocommerce/return?${query}&user_id=${state}`, {
      headers: { Cookie: `${BINDING}=${cookie}`, ...(host === undefined ? {} : { Host: host }) },
    });
  const stateOf = async (res: Response) => {
    const u = new URL(((await res.json()) as { authorize_url: string }).authorize_url);
    return u.searchParams.get("user_id") ?? "";
  };
  const cbBody = (state: string, over: Record<string, unknown> = {}) =>
    JSON.stringify({
      key_id: 3,
      user_id: state,
      consumer_key: KEY.consumerKey,
      consumer_secret: KEY.consumerSecret,
      key_permissions: "read",
      ...over,
    });

  describe("start", () => {
    it("needs a signed-in session, before anything is sent to the store", async () => {
      const res = await start(HOST_A, "");
      expect(res.status).toBe(401);
      expect(sent(HOST_A)).toEqual([]);
      expect(db.flows.size).toBe(0);
    });

    it("answers the authorize URL and the binding cookie, for the session's org; a body that names an org is refused", async () => {
      const res = await start(`https://${HOST_B}/`, "sid=b", { org_id: ORG_A });
      // A body that names an org is not the closed shape: refused, nothing stored.
      expect(res.status).toBe(400);
      expect(db.flows.size).toBe(0);

      const ok = await start(`https://${HOST_B}/shop`, "sid=b");
      expect(ok.status).toBe(200);
      expect(ok.headers.get("cache-control")).toBe("no-store");
      const cookie = ok.headers.get("set-cookie") ?? "";
      const state = await stateOf(ok);
      expect(cookie).toBe(
        `${BINDING}=${state}; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax`,
      );
      expect([...db.flows.values()]).toEqual([
        expect.objectContaining({
          orgId: ORG_B,
          userId: USER_B,
          sessionId: SESSION_B,
          host: HOST_B,
        }),
      ]);
    });

    it("refuses what is not a public https store, a store without wc/v3, and an org that has the store already", async () => {
      for (const store of [
        "http://shop-a.test",
        "https://127.0.0.1",
        "https://api.levyrail.com",
        7,
      ]) {
        const res = await start(store);
        expect(res.status, String(store)).toBe(400);
        expect(((await res.json()) as { type: string }).type).toContain("validation_failed");
      }
      expect(sent(HOST_A)).toEqual([]);

      stores.of(HOST_A).replies.set("GET /wp-json/?_fields=namespaces", {
        status: 200,
        body: '{"namespaces":["wp/v2"]}',
      });
      const noRest = await start(HOST_A);
      expect(noRest.status).toBe(422);
      expect(await noRest.text()).toContain("pretty permalinks");

      stores.of(HOST_A).readOnly();
      const ok = await start(HOST_A);
      const state = await stateOf(ok);
      expect((await back(state, "success=1", state)).headers.get("location")).toBe(
        `${APP}/connections?error=oauth_failed`,
      );
      // Nothing was pending, so the flow is burnt; connect again, then finish, then the store is taken.
      const again = await start(HOST_A);
      const s2 = await stateOf(again);
      expect((await callback(cbBody(s2))).status).toBe(200);
      expect((await back(s2)).headers.get("location")).toBe(
        `${APP}/connections?connected=woocommerce`,
      );
      const dup = await start(HOST_A);
      expect(dup.status).toBe(409);
      // Another org may connect the same store.
      expect((await start(HOST_A, "sid=b")).status).toBe(200);
    });

    it("refuses a body that is not JSON, one over the limit, and does nothing when connecting is off", async () => {
      const post = (body: string) =>
        app.request("/v1/connectors/woocommerce/start", {
          method: "POST",
          headers: { "content-type": "application/json", Cookie: "sid=a" },
          body,
        });
      expect((await post("nope")).status).toBe(400);
      expect((await post(JSON.stringify({ store: "a".repeat(5000) }))).status).toBe(400);
      const off = new Hono<Env>();
      registerWoocommerceConnectRoutes(off, { ...deps, key: null });
      const res = await off.request("/v1/connectors/woocommerce/start", {
        method: "POST",
        headers: { "content-type": "application/json", Cookie: "sid=a" },
        body: JSON.stringify({ store: HOST_A }),
      });
      expect(res.status).toBe(503);
      expect(sent(HOST_A)).toEqual([]);
    });

    it("answers account_locked when the session ended after the gate", async () => {
      db.revoke(ORG_A, USER_A, SESSION_A);
      const res = await start(HOST_A);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { type: string }).type).toContain("account_locked");
    });

    it("refuses a viewer or an approver before anything is sent to a store", async () => {
      const res = await start(HOST_A, "sid=v");
      expect(res.status).toBe(403);
      expect(((await res.json()) as { type: string }).type).toContain("insufficient_role");
      expect(sent(HOST_A)).toEqual([]);
      expect(db.flows.size).toBe(0);
      expect((await start(HOST_A, "sid=a")).status).toBe(200);
    });

    it("runs the per-user limit after the gate and the role, on the session's person, before any request to a store", async () => {
      const who: { orgId: string; userId: string }[] = [];
      const limited = new Hono<Env>();
      registerWoocommerceConnectRoutes(limited, {
        ...deps,
        limits: {
          ...deps.limits,
          start: (_c, w) => {
            who.push(w);
            return Promise.resolve(new Response(null, { status: 429 }));
          },
        },
      });
      const res = await limited.request("/v1/connectors/woocommerce/start", {
        method: "POST",
        headers: { "content-type": "application/json", Cookie: "sid=a" },
        body: JSON.stringify({ store: HOST_A }),
      });
      expect(res.status).toBe(429);
      expect(who).toEqual([{ orgId: ORG_A, userId: USER_A }]);
      expect(sent(HOST_A)).toEqual([]);
      // No session: the gate answers before the limit is asked.
      const anon = await limited.request("/v1/connectors/woocommerce/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ store: HOST_A }),
      });
      expect(anon.status).toBe(401);
      expect(who).toHaveLength(1);
    });
  });

  describe("callback", () => {
    it("takes the key from the store's server with no session, answers an empty 200, and sends nothing to a store", async () => {
      const state = await stateOf(await start(HOST_A));
      stores.clearSeen();
      const res = await callback(cbBody(state));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({});
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(sent(HOST_A)).toEqual([]);
      expect(db.flows.get(sha256Hex(state))?.pending).not.toBeNull();
    });

    it("answers the same 400 for every refusal, so the store learns nothing", async () => {
      const state = await stateOf(await start(HOST_A));
      const used = await stateOf(await start(HOST_B, "sid=b"));
      expect((await callback(cbBody(used))).status).toBe(200);
      const bodies = new Set<string>();
      for (const body of [
        cbBody("A".repeat(43)), // unknown state
        cbBody(used), // used
        cbBody(state, { key_permissions: "write" }), // a key that can write
        "not json",
        cbBody(state, { org_id: ORG_B }), // a field outside the closed shape
        cbBody(state, { consumer_key: "ck_x" }),
      ]) {
        const res = await callback(body);
        expect(res.status, body).toBe(400);
        bodies.add((await res.text()).replace(/"instance":"[^"]*"/, ""));
      }
      expect(bodies.size).toBe(1);
    });

    it("refuses a body over 4 KiB before reading it into the database", async () => {
      const state = await stateOf(await start(HOST_A));
      db.calls.length = 0;
      // A body of the closed shape, long only in its key id: the size limit is what refuses it.
      const res = await callback(cbBody(state, { key_id: "9".repeat(5000) }));
      expect(res.status).toBe(400);
      expect(db.calls).toEqual([]);
      expect((await callback(cbBody(state))).status).toBe(200);
    });

    it("runs the limit guard first", async () => {
      const limited = new Hono<Env>();
      registerWoocommerceConnectRoutes(limited, {
        ...deps,
        limits: {
          ...deps.limits,
          callback: () => Promise.resolve(new Response(null, { status: 429 })),
        },
      });
      const res = await limited.request("/v1/connectors/woocommerce/callback", {
        method: "POST",
        body: "{}",
      });
      expect(res.status).toBe(429);
      expect(db.calls).toEqual([]);
    });
  });

  describe("return", () => {
    it("connects the store of the flow and goes to the configured connectors page, clearing the cookie", async () => {
      const state = await stateOf(await start(`https://${HOST_B}/`, "sid=b"));
      expect((await callback(cbBody(state))).status).toBe(200);
      stores.clearSeen();
      const res = await back(state);
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe(`${APP}/connections?connected=woocommerce`);
      expect(res.headers.get("set-cookie")).toBe(
        `${BINDING}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
      );
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(sent(HOST_B)).toEqual([PRODUCTS, PROBE]);
      expect(sent(HOST_A)).toEqual([]);
      expect(db.accounts.map((a) => [a.orgId, a.host])).toEqual([[ORG_B, HOST_B]]);
    });

    it("goes only to the configured origin, whatever Host or query a request carries", async () => {
      const state = await stateOf(await start(HOST_A));
      expect((await callback(cbBody(state))).status).toBe(200);
      const res = await back(
        state,
        "success=1&redirect=https://evil.test&return_url=https://evil.test",
        state,
        "evil.test",
      );
      expect(res.headers.get("location")).toBe(`${APP}/connections?connected=woocommerce`);
    });

    it("sends the person back with an error code, and never with a value of the store", async () => {
      // No cookie: nothing is live, and the flow the store named is burnt.
      const gone = await stateOf(await start(HOST_A));
      const none = await app.request(`/v1/connectors/woocommerce/return?success=1&user_id=${gone}`);
      expect(none.headers.get("location")).toBe(`${APP}/connections?error=oauth_failed`);
      expect((await callback(cbBody(gone))).status).toBe(400);
      // The person pressed Deny.
      const state = await stateOf(await start(HOST_A));
      expect((await callback(cbBody(state))).status).toBe(200);
      const denied = await back(state, "success=0");
      expect(denied.headers.get("location")).toBe(`${APP}/connections?error=oauth_denied`);
      // A key that can write.
      const s2 = await stateOf(await start(HOST_A));
      expect((await callback(cbBody(s2))).status).toBe(200);
      stores.of(HOST_A).replies.set(PROBE, { status: 404, body: "{}" });
      const writes = await back(s2);
      expect(writes.headers.get("location")).toBe(`${APP}/connections?error=key_can_write`);
      // A key the store does not accept.
      stores.of(HOST_A).readOnly();
      const s3 = await stateOf(await start(HOST_A));
      expect((await callback(cbBody(s3))).status).toBe(200);
      stores.of(HOST_A).replies.set(PRODUCTS, { status: 401, body: "{}" });
      expect((await back(s3)).headers.get("location")).toBe(
        `${APP}/connections?error=key_check_failed`,
      );
      expect(db.accounts).toEqual([]);
      for (const l of [...logged, denied.headers.get("location") ?? ""]) {
        expect(l).not.toContain(KEY.consumerKey);
        expect(l).not.toContain(KEY.consumerSecret);
      }
    });

    it("needs the cookie of the browser that started the flow: another org's cookie binds nothing and burns the flow it names", async () => {
      const a = await stateOf(await start(HOST_A));
      const b = await stateOf(await start(HOST_B, "sid=b"));
      expect((await callback(cbBody(a))).status).toBe(200);
      expect((await callback(cbBody(b))).status).toBe(200);
      stores.clearSeen();
      expect((await back(a, "success=1", b)).headers.get("location")).toBe(
        `${APP}/connections?error=oauth_failed`,
      );
      expect(sent(HOST_A)).toEqual([]);
      expect(sent(HOST_B)).toEqual([]);
      expect(db.accounts).toEqual([]);
      // The flow the wrong cookie named is burnt; the other browser still connects its own org's store.
      expect((await back(a)).headers.get("location")).toBe(`${APP}/connections?error=oauth_failed`);
      expect((await back(b)).headers.get("location")).toBe(
        `${APP}/connections?connected=woocommerce`,
      );
      expect(db.accounts.map((x) => [x.orgId, x.host])).toEqual([[ORG_B, HOST_B]]);
    });
  });
});
