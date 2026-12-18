// The three steps of the WooCommerce connect flow (docs/connectors/woocommerce.md §5, §9 cases 12 to
// 14; ADR-011c §2) against a fake of C1's six `woocommerce_*` functions that follows their rules
// (0143), and two local HTTPS stores. Two orgs, two stores. The fake is not the database: the
// Postgres adapter and its two-org test come with the wiring PR.
import { sha256Hex } from "@levyrail/oauth-core";
import { type SealedSecret, openConnectorSecret } from "@levyrail/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type WoocommerceConnectDeps,
  WOOCOMMERCE_FLOW_TTL_SECONDS,
  accountLabel,
  acceptCallback,
  authorizeUrl,
  finishReturn,
  pendingBinding,
  startConnect,
} from "../src/woocommerce-connect/flow.js";
import {
  AUTH_ERROR,
  BASIC,
  HOST_A,
  HOST_B,
  INDEX,
  KEY,
  PROBE,
  PRODUCTS,
  Stores,
  makeCert,
} from "./woo-store-harness.js";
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

/** A store host of 194 characters (the limit is 200): longer than a connector label may be. */
const LONG_HOST = `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.example.com`;

describe("WooCommerce connect flow", () => {
  let stores: Stores;
  let db: FakeStore;
  let logged: string[];
  let deps: WoocommerceConnectDeps;

  beforeAll(async () => {
    const made = makeCert([LONG_HOST]);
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
    db.allow(ORG_A, USER_A, SESSION_A);
    db.allow(ORG_B, USER_B, SESSION_B);
    logged = [];
    deps = {
      store: db,
      key: SEALING,
      appOrigin: APP,
      network: stores.network(),
      logger: { error: (m) => logged.push(m) },
    };
  });

  const sessionA = { orgId: ORG_A, userId: USER_A, sessionId: SESSION_A };
  const sessionB = { orgId: ORG_B, userId: USER_B, sessionId: SESSION_B };
  const sent = (host: string) => stores.of(host).seen.map((s) => `${s.method} ${s.url}`);
  const body = (state: string, over: Record<string, unknown> = {}) =>
    JSON.stringify({
      key_id: 5,
      user_id: state,
      consumer_key: KEY.consumerKey,
      consumer_secret: KEY.consumerSecret,
      key_permissions: "read",
      ...over,
    });
  /** Start for a session and a store; the state the store would send back. */
  const start = async (session = sessionA, host = HOST_A) => {
    const r = await startConnect(deps, session, `https://${host}/`);
    if (r.kind !== "started") throw new Error(`start gave ${r.kind}`);
    return r.state;
  };
  const ret = (state: string, over: { cookie?: string; state?: string; success?: string } = {}) =>
    finishReturn(deps, {
      cookie: over.cookie ?? state,
      state: over.state ?? state,
      success: over.success ?? "1",
    });
  /** A flow taken to the point where the key is pending. */
  const pending = async (session = sessionA, host = HOST_A) => {
    const state = await start(session, host);
    expect(await acceptCallback(deps, body(state))).toBe(true);
    return state;
  };

  describe("start", () => {
    it("takes the org, the user and the session from the session, and the host from the store typed", async () => {
      const r = await startConnect(deps, sessionA, "https://Shop-A.test/shop?x=1");
      expect(r.kind).toBe("started");
      expect([...db.flows.values()]).toEqual([
        expect.objectContaining({
          orgId: ORG_A,
          userId: USER_A,
          sessionId: SESSION_A,
          host: HOST_A,
          consumed: false,
        }),
      ]);
      const f = [...db.flows.values()][0];
      expect((f?.expiresAt ?? 0) - db.now).toBe(WOOCOMMERCE_FLOW_TTL_SECONDS * 1000);
      // Only the index was asked, with no key.
      expect(sent(HOST_A)).toEqual([INDEX.slice(4)].map((p) => `GET ${p}`));
      expect(stores.of(HOST_A).seen[0]?.headers.authorization).toBeUndefined();
    });

    it("answers the store's authorize URL: a read key for Levyrail, the state as user_id, the return and the callback of the configured origin", async () => {
      const r = await startConnect(deps, sessionA, HOST_A);
      if (r.kind !== "started") throw new Error(r.kind);
      const u = new URL(r.authorizeUrl);
      expect(`${u.origin}${u.pathname}`).toBe(`https://${HOST_A}/wc-auth/v1/authorize`);
      expect(Object.fromEntries(u.searchParams)).toEqual({
        app_name: "Levyrail",
        scope: "read",
        user_id: r.state,
        return_url: `${APP}/v1/connectors/woocommerce/return`,
        callback_url: `${APP}/v1/connectors/woocommerce/callback`,
      });
      expect(r.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(r.authorizeUrl).toBe(authorizeUrl(HOST_A, APP, r.state));
      // The state is stored hashed, never as it is.
      expect([...db.flows.keys()]).toEqual([sha256Hex(r.state)]);
      expect(r.authorizeUrl.length).toBeLessThan(2040);
    });

    it("refuses a store that is not a public https name, and sends nothing to it", async () => {
      for (const v of [
        "http://shop-a.test",
        "https://127.0.0.1",
        "https://localhost",
        "https://api.levyrail.com",
        "https://user:pw@shop-a.test",
        "https://shop-a.test:8443",
        {},
        "",
      ]) {
        expect(await startConnect(deps, sessionA, v), JSON.stringify(v)).toEqual({
          kind: "refused",
          code: "invalid_store",
        });
      }
      expect(db.calls).toEqual([]);
      expect(sent(HOST_A)).toEqual([]);
    });

    it("refuses a store that resolves to a private address, one whose /wp-json/ redirects, and one without wc/v3", async () => {
      const prod = {
        ...deps,
        network: stores.productionNetwork(() =>
          Promise.resolve([{ address: "10.0.0.7", family: 4 }]),
        ),
      };
      expect(await startConnect(prod, sessionA, HOST_A)).toEqual({
        kind: "refused",
        code: "rest_unavailable",
      });
      expect(sent(HOST_A)).toEqual([]);

      stores.of(HOST_A).replies.set(INDEX, { status: 302, location: `https://${HOST_B}/wp-json/` });
      expect(await startConnect(deps, sessionA, HOST_A)).toEqual({
        kind: "refused",
        code: "rest_unavailable",
      });
      expect(sent(HOST_B)).toEqual([]);
      stores.of(HOST_A).replies.set(INDEX, { status: 200, body: '{"namespaces":["wp/v2"]}' });
      expect(await startConnect(deps, sessionA, HOST_A)).toEqual({
        kind: "refused",
        code: "rest_unavailable",
      });
      expect(db.flows.size).toBe(0);
    });

    it("refuses an org that has a live account for the store, and lets another org connect the same store", async () => {
      const state = await pending();
      expect((await ret(state)).kind).toBe("connected");
      expect(await startConnect(deps, sessionA, HOST_A)).toEqual({ kind: "connector_exists" });
      const b = await startConnect(deps, sessionB, HOST_A);
      expect(b.kind).toBe("started");
      // The same org may connect another store.
      expect((await startConnect(deps, sessionA, HOST_B)).kind).toBe("started");
    });

    it("refuses a store of the deployment's own hosts at start, and again at the return", async () => {
      const own = { ...deps, ownHosts: new Set([HOST_A]) };
      expect(await startConnect(own, sessionA, HOST_A)).toEqual({
        kind: "refused",
        code: "invalid_store",
      });
      // A flow that was made before the host became one: the return sends the key nowhere.
      const state = await pending();
      stores.clearSeen();
      expect(await finishReturn(own, { cookie: state, state, success: "1" })).toEqual({
        kind: "failed",
        error: "key_check_failed",
      });
      expect(sent(HOST_A)).toEqual([]);
      expect(db.accounts).toEqual([]);
    });

    it("makes no flow for a session that is not live, and does nothing when connecting is off", async () => {
      db.revoke(ORG_A, USER_A, SESSION_A);
      expect(await startConnect(deps, sessionA, HOST_A)).toEqual({ kind: "not_allowed" });
      expect(db.flows.size).toBe(0);
      sentReset();
      expect(await startConnect({ ...deps, key: null }, sessionB, HOST_A)).toEqual({
        kind: "unavailable",
      });
      expect(sent(HOST_A)).toEqual([]);
    });
    const sentReset = () => {
      stores.clearSeen();
    };
  });

  describe("callback", () => {
    it("keeps the key sealed as the flow's pending secret, with the org and the host of the flow, and makes no outbound call", async () => {
      const state = await start(sessionB, HOST_B);
      stores.clearSeen();
      expect(await acceptCallback(deps, body(state))).toBe(true);
      const f = db.flows.get(sha256Hex(state));
      expect(f).toMatchObject({ orgId: ORG_B, host: HOST_B, consumed: true });
      expect(f?.pending).not.toBeNull();
      // Nothing was sent to any store: no check happens before the person returns.
      expect(sent(HOST_A)).toEqual([]);
      expect(sent(HOST_B)).toEqual([]);
      // It opens only for this flow, org and store.
      const opened = (orgId: string, host: string, hash: string) =>
        openConnectorSecret(SEALING, pendingBinding(orgId, host, hash), f?.pending as SealedSecret);
      expect(opened(ORG_B, HOST_B, sha256Hex(state))).toBe(
        `${KEY.consumerKey}:${KEY.consumerSecret}`,
      );
      expect(opened(ORG_A, HOST_B, sha256Hex(state))).toBeNull();
      expect(opened(ORG_B, HOST_A, sha256Hex(state))).toBeNull();
      expect(opened(ORG_B, HOST_B, sha256Hex("other"))).toBeNull();
      // Not as an account's secret either: the pending seal has its own domain.
      const { accountId } = pendingBinding(ORG_B, HOST_B, sha256Hex(state));
      expect(
        openConnectorSecret(
          SEALING,
          { orgId: ORG_B, accountId, provider: "woocommerce", host: HOST_B },
          f?.pending as SealedSecret,
        ),
      ).toBeNull();
    });

    it("refuses an unknown, used or expired state, with no outbound call and nothing stored", async () => {
      expect(await acceptCallback(deps, body("A".repeat(43)))).toBe(false);
      const used = await pending();
      expect(await acceptCallback(deps, body(used))).toBe(false);
      const expired = await start();
      db.now += (WOOCOMMERCE_FLOW_TTL_SECONDS + 1) * 1000;
      expect(await acceptCallback(deps, body(expired))).toBe(false);
      expect(db.flows.get(sha256Hex(expired))?.pending).toBeNull();
      expect(sent(HOST_B)).toEqual([]);
    });

    it("refuses a body that is not exactly the five fields, without touching the database; the state is still good afterwards", async () => {
      const state = await start();
      db.calls.length = 0;
      const ok = JSON.parse(body(state)) as Record<string, unknown>;
      const bad: unknown[] = [
        "not json",
        "[]",
        "null",
        JSON.stringify({ ...ok, org_id: ORG_B }),
        JSON.stringify({ ...ok, host: HOST_B }),
        JSON.stringify({ ...ok, user_id: undefined }),
        JSON.stringify({ ...ok, consumer_key: undefined }),
        JSON.stringify({ ...ok, consumer_key: `ck_${"a".repeat(39)}` }),
        JSON.stringify({ ...ok, consumer_secret: `cs_${"G".repeat(40)}` }),
        JSON.stringify({ ...ok, consumer_secret: KEY.consumerKey }),
        JSON.stringify({ ...ok, user_id: state.slice(1) }),
        JSON.stringify({ ...ok, user_id: 5 }),
        JSON.stringify({ ...ok, key_id: { a: 1 } }),
        JSON.stringify({ ...ok, key_id: undefined }),
      ];
      for (const text of bad)
        expect(await acceptCallback(deps, text as string), String(text)).toBe(false);
      expect(db.calls).toEqual([]);
      expect(await acceptCallback(deps, body(state))).toBe(true);
    });

    it("stores nothing for a key that can write, and burns the flow so a replay with a read key cannot bind", async () => {
      for (const permission of ["write", "read_write", "", 1, null]) {
        const state = await start();
        expect(
          await acceptCallback(deps, body(state, { key_permissions: permission })),
          String(permission),
        ).toBe(false);
        expect(db.flows.has(sha256Hex(state))).toBe(false);
        expect(await acceptCallback(deps, body(state))).toBe(false);
      }
      expect([...db.flows.values()].filter((f) => f.pending !== null)).toEqual([]);
    });

    it("takes the org and the host from the flow, whatever a store claims", async () => {
      // A flow of org B for store B; a callback whose body names nothing else cannot move it.
      const state = await start(sessionB, HOST_B);
      expect(await acceptCallback(deps, body(state, { org_id: ORG_A }))).toBe(false);
      expect(await acceptCallback(deps, body(state))).toBe(true);
      expect(db.flows.get(sha256Hex(state))).toMatchObject({ orgId: ORG_B, host: HOST_B });
    });

    it("stores one pending key when two callbacks race on one state", async () => {
      const state = await start();
      const results = await Promise.all([
        acceptCallback(deps, body(state)),
        acceptCallback(deps, body(state)),
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect([...db.flows.values()].filter((f) => f.pending !== null)).toHaveLength(1);
    });

    it("answers false on a database error, and logs no value", async () => {
      const state = await start();
      db.failOn = "storePending";
      expect(await acceptCallback(deps, body(state))).toBe(false);
      expect(logged).toEqual(["woocommerce callback: database error"]);
      expect(logged.join(" ")).not.toContain(KEY.consumerKey);
      expect(await acceptCallback({ ...deps, key: null }, body(state))).toBe(false);
    });
  });

  describe("return", () => {
    it("connects a store whose host is 194 characters: the label is cut to 80, the host is kept whole", async () => {
      const long = LONG_HOST;
      expect(long).toHaveLength(194);
      deps = { ...deps, network: stores.network({ devPrivateHosts: new Set([long]) }) };
      stores.of(long).readOnly();
      const state = await pending(sessionA, long);
      expect(await ret(state)).toEqual({ kind: "connected" });
      const acct = db.accounts[0];
      expect(acct?.host).toBe(long);
      expect(acct?.label).toHaveLength(80);
      expect(acct?.label).toBe(`${long.slice(0, 79)}…`);
      expect(accountLabel("shop.example.com")).toBe("shop.example.com");
      expect(accountLabel("x".repeat(80))).toBe("x".repeat(80));
      expect(accountLabel("x".repeat(81))).toHaveLength(80);
    });

    it("stores the account after the key check and the refused-write probe, for the flow's org and store only, sealed for that account", async () => {
      const state = await pending(sessionB, HOST_B);
      stores.clearSeen();
      stores.of(HOST_B).readOnly();
      expect(await ret(state)).toEqual({ kind: "connected" });
      expect(sent(HOST_B)).toEqual([PRODUCTS, PROBE]);
      // The key that went out is the callback's own, in a Basic header.
      expect(stores.of(HOST_B).seen.map((r) => r.headers.authorization)).toEqual([BASIC, BASIC]);
      expect(sent(HOST_A)).toEqual([]);
      expect(db.accounts).toHaveLength(1);
      const acct = db.accounts[0];
      expect(acct).toMatchObject({ orgId: ORG_B, host: HOST_B, label: HOST_B, createdBy: USER_B });
      expect(
        openConnectorSecret(
          SEALING,
          { orgId: ORG_B, accountId: acct?.id ?? "", provider: "woocommerce", host: HOST_B },
          acct?.sealed as SealedSecret,
        ),
      ).toBe(`${KEY.consumerKey}:${KEY.consumerSecret}`);
      // Not for another org, account or store.
      expect(
        openConnectorSecret(
          SEALING,
          { orgId: ORG_A, accountId: acct?.id ?? "", provider: "woocommerce", host: HOST_B },
          acct?.sealed as SealedSecret,
        ),
      ).toBeNull();
      // The flow is gone: a second return finds nothing, and the key is not checked again.
      stores.clearSeen();
      expect(await ret(state)).toEqual({ kind: "failed", error: "oauth_failed" });
      expect(sent(HOST_B)).toEqual([]);
      expect(db.accounts).toHaveLength(1);
    });

    it("needs the cookie of the browser that started the flow: with none, another's, or a state the store changed, nothing is live and the named flow's key is deleted", async () => {
      const refused = { kind: "failed", error: "oauth_failed" };
      // No cookie at all.
      let state = await pending();
      db.calls.length = 0;
      stores.clearSeen();
      expect(await finishReturn(deps, { cookie: undefined, state, success: "1" })).toEqual(refused);
      expect(db.flows.has(sha256Hex(state))).toBe(false);
      expect(db.calls).toEqual(["abort"]);
      // The cookie of another flow: the flow the store named is burnt, the other one is not touched.
      state = await pending();
      const other = await pending(sessionB, HOST_B);
      expect(await finishReturn(deps, { cookie: other, state, success: "1" })).toEqual(refused);
      expect(db.flows.has(sha256Hex(state))).toBe(false);
      expect(db.flows.get(sha256Hex(other))?.pending).not.toBeNull();
      // A state the store changed on its way back: the cookie's flow is not the named one.
      const mine = await pending();
      expect(
        await finishReturn(deps, { cookie: mine, state: "A".repeat(43), success: "1" }),
      ).toEqual(refused);
      expect(db.flows.get(sha256Hex(mine))?.pending).not.toBeNull();
      // No state that has the form of one, or connecting is off: no database call at all.
      db.calls.length = 0;
      stores.clearSeen();
      for (const bad of [undefined, "short", `${"A".repeat(42)}!`, "A".repeat(44)]) {
        expect(await finishReturn(deps, { cookie: mine, state: bad, success: "1" })).toEqual(
          refused,
        );
      }
      expect(
        await finishReturn({ ...deps, key: null }, { cookie: mine, state: mine, success: "1" }),
      ).toEqual(refused);
      expect(db.calls).toEqual([]);
      expect(sent(HOST_A)).toEqual([]);
      expect(sent(HOST_B)).toEqual([]);
      // The flow of the real browser still works while nobody burnt it.
      expect(await ret(mine)).toEqual({ kind: "connected" });
    });

    it("burns the flow when the person pressed Deny, with any key the store sent, and checks nothing", async () => {
      for (const success of ["0", "", "true", "yes"]) {
        const state = await pending();
        stores.clearSeen();
        expect(await ret(state, { success }), success).toEqual({
          kind: "failed",
          error: "oauth_denied",
        });
        expect(db.flows.has(sha256Hex(state))).toBe(false);
        expect(sent(HOST_A)).toEqual([]);
      }
      expect(db.accounts).toEqual([]);
    });

    it("stores nothing, and sends nothing to the store, when the session ended, the user left the org, or the org is locked", async () => {
      const state = await pending();
      db.revoke(ORG_A, USER_A, SESSION_A);
      stores.clearSeen();
      expect(await ret(state)).toEqual({ kind: "failed", error: "oauth_failed" });
      expect(sent(HOST_A)).toEqual([]);
      expect(db.accounts).toEqual([]);
      // The key was taken and the flow burnt with it.
      expect(db.flows.has(sha256Hex(state))).toBe(false);
    });

    it("stores nothing for a flow that expired: it is not live, and its key waits for the sweep", async () => {
      const state = await pending();
      db.now += (WOOCOMMERCE_FLOW_TTL_SECONDS + 1) * 1000;
      stores.clearSeen();
      expect(await ret(state)).toEqual({ kind: "failed", error: "oauth_failed" });
      expect(sent(HOST_A)).toEqual([]);
      expect(db.accounts).toEqual([]);
      // Not live: the flow's row and its pending key wait for the sweep of the next start.
      expect(await acceptCallback(deps, body(state))).toBe(false);
    });

    it("burns a flow whose store never called back, so a late callback cannot bind a key", async () => {
      const state = await start();
      expect(await ret(state)).toEqual({ kind: "failed", error: "oauth_failed" });
      expect(db.flows.has(sha256Hex(state))).toBe(false);
      expect(await acceptCallback(deps, body(state))).toBe(false);
    });

    it("stores nothing for a key that can write (the probe finds the product id 0 missing), once, and burns the flow", async () => {
      const state = await pending();
      stores.of(HOST_A).replies.set(PROBE, {
        status: 404,
        body: '{"code":"woocommerce_rest_product_invalid_id"}',
      });
      stores.of(HOST_A).seen.length = 0;
      expect(await ret(state)).toEqual({ kind: "failed", error: "key_can_write" });
      expect(sent(HOST_A).filter((s) => s.startsWith("DELETE"))).toHaveLength(1);
      expect(db.accounts).toEqual([]);
      expect([...db.flows.values()]).toEqual([]);
      // Never probed again.
      stores.of(HOST_A).seen.length = 0;
      expect(await ret(state)).toEqual({ kind: "failed", error: "oauth_failed" });
      expect(sent(HOST_A)).toEqual([]);
    });

    it("stores nothing for a key the store does not accept, or any other answer of the probe", async () => {
      const cases: [string, { status: number; body?: string }][] = [
        [PRODUCTS, { status: 401, body: AUTH_ERROR }],
        [PRODUCTS, { status: 500 }],
        [PROBE, { status: 403, body: AUTH_ERROR }],
        [PROBE, { status: 401, body: '{"code":"rest_forbidden"}' }],
        [PROBE, { status: 502, body: "<html>" }],
      ];
      for (const [route, reply] of cases) {
        const state = await pending();
        stores.of(HOST_A).replies.set(route, reply);
        expect(await ret(state), `${route} ${String(reply.status)}`).toEqual({
          kind: "failed",
          error: "key_check_failed",
        });
        expect(db.flows.has(sha256Hex(state))).toBe(false);
        stores.of(HOST_A).readOnly();
      }
      expect(db.accounts).toEqual([]);
    });

    it("judges a callback on the flow's own store: a key made for another store, sent with another org's state, is refused there and binds nothing", async () => {
      const state = await start(sessionB, HOST_B);
      // A key of the right form that store B does not know (it is store A's, say).
      const foreign = {
        consumer_key: `ck_${"c3".repeat(20)}`,
        consumer_secret: `cs_${"d4".repeat(20)}`,
      };
      expect(await acceptCallback(deps, body(state, foreign))).toBe(true);
      stores.clearSeen();
      expect(await ret(state)).toEqual({ kind: "failed", error: "key_check_failed" });
      // Only the flow's host was asked, once, and nothing was probed or stored for either org.
      expect(sent(HOST_B)).toEqual([PRODUCTS]);
      expect(sent(HOST_A)).toEqual([]);
      expect(db.accounts).toEqual([]);
      expect(db.flows.size).toBe(0);
    });

    it("sends the key to the flow's store only, even when a store redirects to the other", async () => {
      const state = await pending(sessionA, HOST_A);
      stores.of(HOST_A).replies.set(PRODUCTS, { status: 302, location: `https://${HOST_B}/x` });
      stores.of(HOST_B).seen.length = 0;
      expect((await ret(state)).kind).toBe("failed");
      expect(sent(HOST_B)).toEqual([]);
    });

    it("reports connector_exists when the org got an account for the store meanwhile, and stores nothing of this key", async () => {
      const first = await pending();
      const second = await pending(sessionA, HOST_A).catch(() => null);
      // The second start is refused only once the first is connected; here both flows exist.
      expect(second).not.toBeNull();
      expect((await ret(first)).kind).toBe("connected");
      expect(await ret(second as string)).toEqual({ kind: "failed", error: "connector_exists" });
      expect(db.accounts).toHaveLength(1);
    });

    it("lets exactly one of two concurrent returns connect, and never burns the flow of the winner on the loser's answer", async () => {
      const state = await pending();
      const results = await Promise.all([ret(state), ret(state)]);
      expect(results.filter((r) => r.kind === "connected")).toHaveLength(1);
      expect(results.filter((r) => r.kind === "failed")).toEqual([
        { kind: "failed", error: "oauth_failed" },
      ]);
      expect(db.accounts).toHaveLength(1);
    });

    it("keeps two orgs' flows for one store apart: each gets its own account and nothing of the other's", async () => {
      const a = await pending(sessionA, HOST_A);
      const b = await pending(sessionB, HOST_A);
      expect((await ret(a)).kind).toBe("connected");
      expect((await ret(b)).kind).toBe("connected");
      expect(db.accounts.map((x) => [x.orgId, x.host]).sort()).toEqual([
        [ORG_A, HOST_A],
        [ORG_B, HOST_A],
      ]);
      expect(db.accounts[0]?.id).not.toBe(db.accounts[1]?.id);
    });

    it("answers oauth_failed and burns the flow on a database error, and logs no value", async () => {
      const state = await pending();
      db.failOn = "complete";
      db.calls.length = 0;
      expect(await ret(state)).toEqual({ kind: "failed", error: "oauth_failed" });
      expect(db.flows.has(sha256Hex(state))).toBe(false);
      expect(logged.join(" ")).not.toContain(KEY.consumerKey);
      expect(logged.join(" ")).not.toContain(KEY.consumerSecret);
      expect(logged.join(" ")).not.toContain("database complete failed");
    });

    it("leaves no part of the key in any result", async () => {
      const results = [];
      for (const route of [PROBE, PRODUCTS, "ok"]) {
        const state = await pending();
        stores.of(HOST_A).readOnly();
        if (route === PROBE) stores.of(HOST_A).replies.set(PROBE, { status: 404, body: "{}" });
        if (route === PRODUCTS)
          stores.of(HOST_A).replies.set(PRODUCTS, { status: 401, body: "{}" });
        results.push(JSON.stringify(await ret(state)));
        if (route === "ok") db.accounts.length = 0;
      }
      for (const r of results) {
        expect(r).not.toContain(KEY.consumerKey);
        expect(r).not.toContain(KEY.consumerSecret);
      }
    });
  });
});
