// REAL POSTGRES + a local HTTPS server as two WooCommerce stores: the worker's `connector_read` of
// `woocommerce.refund_order` and `woocommerce.create_product` (docs/connectors/woocommerce.md §1,
// §3, §4, §9). Two tenants, A and B: A has two stores, B has one store that A also has, each account
// with its own key. Every action has a token as an agent's would; its time is moved back so that the
// store's objects can be stamped after it and before the read.
import { randomBytes, randomUUID } from "node:crypto";
import {
  type ConnectorRead,
  type ConnectorReadRequest,
  woocommerceCreateProductAdapter,
  woocommerceRefundOrderAdapter,
} from "@levyrail/connectors-verified";
import {
  executionTokens,
  reportExecutionResult,
  revokeConnectorAccount,
  sealConnectorSecret,
  withOrg,
} from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hex } from "../../../packages/db/test/action-fixtures.js";
import {
  type DelegatedTenant,
  type StartedAction,
  delegatedTenant,
  startDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { DEFAULT_REGISTRY } from "../src/run.js";
import { connectorRequest, judgeConnectorRead } from "../src/verify/connector-check.js";
import { connectorReadPort } from "../src/verify/connector-read.js";
import { PROVIDER_HOSTS, providerLookup, startConnectorSite } from "./connector-site.js";

const SHOP = "shop.example.com";
const STORE = "store.example.org";
const API = "/wp-json/wc/v3";
const REFUND_FIELDS = "dp=6&_fields=id,amount,refunded_payment,date_created_gmt";
const PRODUCT_FIELDS = "_fields=id,slug,name,status,type,date_created_gmt";
const CANARY = "CANARY-9d1c";
/** A key in the store's form, of repeated characters: obviously not a real one. */
const fakeKey = (c: string, d: string) => `ck_${c.repeat(40)}:cs_${d.repeat(40)}`;
const KEY = { aShop: fakeKey("a", "b"), aStore: fakeKey("c", "d"), bShop: fakeKey("e", "f") };
const basic = (k: string) => `Basic ${Buffer.from(k, "utf8").toString("base64")}`;
const gmt = (d: Date) => d.toISOString().slice(0, 19);

describe("the worker registers both WooCommerce types", () => {
  it("the registry knows them, and a plan's shape picks the read", () => {
    expect(DEFAULT_REGISTRY.resolve("woocommerce.refund_order", "delegated")).toBe(
      woocommerceRefundOrderAdapter,
    );
    expect(DEFAULT_REGISTRY.resolve("woocommerce.create_product", "delegated")).toBe(
      woocommerceCreateProductAdapter,
    );
    const refund = { provider: "woocommerce", store: SHOP, order: { id: "1001" } };
    const product = { provider: "woocommerce", store: SHOP, slug: "blue-mug" };
    expect(connectorRequest(refund, "act-1")).toMatchObject({ operation: "refunds_for_order" });
    expect(connectorRequest(product, "act-1")).toMatchObject({ operation: "product_by_slug" });
  });
});

describePg("connector_read port: WooCommerce (real Postgres, fake stores)", () => {
  let pgx: FreshPostgres;
  let site: Awaited<ReturnType<typeof startConnectorSite>>;
  let a: DelegatedTenant;
  let b: DelegatedTenant;
  let aShop: string;
  const key = { id: "k1", key: randomBytes(32) };

  /** Every reading of the worker's clock, as the number of requests the store had seen then. */
  let clock: number[] = [];
  let env = "development";
  const deps = () => ({
    db: pgx.worker,
    key,
    devPort: site.port,
    now: () => {
      clock.push(site.seen.length);
      return new Date();
    },
    read: {
      devPrivateHosts: new Set<string>(PROVIDER_HOSTS),
      ca: site.ca,
      lookup: providerLookup,
      env: { LEVYRAIL_ENV: env },
      timeoutMs: 1500,
    },
  });
  /** A live account and its sealed key, as part B's return function will store them. */
  const connect = async (t: DelegatedTenant, host: string, secret: string) => {
    const id = randomUUID();
    const sealed = sealConnectorSecret(
      key,
      { orgId: t.org, accountId: id, provider: "woocommerce", host },
      secret,
    );
    await queryRows(
      pgx.admin,
      sql`insert into connector_accounts (id, org_id, provider, label, host, credential_ref, created_by_user_id)
          values (${id}::uuid, ${t.org}::uuid, 'woocommerce', 'Store', ${host}, ${`connector/${id}`}, ${t.user}::uuid)`,
    );
    await queryRows(
      pgx.admin,
      sql`insert into connector_secrets (account_id, org_id, key_id, nonce, ciphertext, created_at)
          select a.id, a.org_id, ${sealed.keyId}, ${Buffer.from(sealed.nonce)}, ${Buffer.from(sealed.ciphertext)}, a.created_at
            from connector_accounts a where a.id = ${id}::uuid`,
    );
    return id;
  };
  const call = (t: DelegatedTenant, req: ConnectorReadRequest) =>
    (connectorReadPort(deps(), t.org) as (r: ConnectorReadRequest) => Promise<ConnectorRead<unknown>>)(req); // prettier-ignore
  const refundReq = (s: StartedAction, store = SHOP, order = "1001"): ConnectorReadRequest => ({
    provider: "woocommerce",
    operation: "refunds_for_order",
    params: {
      provider: "woocommerce",
      store,
      order: { id: order },
      amount_micros: "10490000",
      currency: "EUR",
    },
    action_id: s.action,
  });
  const productReq = (s: StartedAction, store = SHOP, slug = "blue-mug"): ConnectorReadRequest => ({
    provider: "woocommerce",
    operation: "product_by_slug",
    params: { provider: "woocommerce", store, slug, name: "Blue mug", status: "draft" },
    action_id: s.action,
  });
  const report = (s: StartedAction, externalActionId: string) =>
    withOrg(pgx.app, s.org, (tx) =>
      reportExecutionResult(tx, {
        actionId: s.action,
        tokenId: s.tokenId,
        tokenHash: s.tokenHash,
        apiKeyId: s.key,
        outcome: "succeeded",
        externalActionId,
        cost: { state: "unknown" },
        idempotencyKey: `report:${s.action}`,
        fingerprint: hex(`body:${s.action}`),
      }),
    );
  /** An action whose token was issued 30 seconds ago, with the agent's report if any. */
  const started = async (t: DelegatedTenant, id: string | null) => {
    const s = await startDelegated(pgx.app, t, t.keys[0]);
    // The token row is guarded against any change; set-up only, as other worker tests move a time.
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update execution_tokens set issued_at = issued_at - interval '30 seconds' where action_id = ${s.action}::uuid`,
      );
    });
    if (id !== null) await report(s, id);
    return s;
  };
  const issuedAt = async (s: StartedAction) =>
    (
      await withOrg(pgx.app, s.org, (tx) =>
        tx
          .select({ at: executionTokens.issuedAt })
          .from(executionTokens)
          .where(eq(executionTokens.actionId, s.action)),
      )
    )[0]?.at as Date;
  /** Ten seconds after the token, as the store stamps it: in the past, after the window. */
  const after = async (s: StartedAction) => gmt(new Date((await issuedAt(s)).getTime() + 10_000));
  const order = (host: string, id = "1001", currency = "EUR") =>
    site.routes.set(`${host} ${API}/orders/${id}?_fields=id,currency`, {
      status: 200,
      json: { id: Number(id), currency, billing: { email: `${CANARY}@x.test` } },
    });
  const refund = (id: number, created: string, over = {}) => ({
    id,
    amount: "10.490000",
    refunded_payment: true,
    date_created_gmt: created,
    reason: CANARY,
    ...over,
  });

  beforeAll(async () => {
    pgx = await freshPostgres();
    site = await startConnectorSite();
    a = await delegatedTenant(pgx, "WooA", 1_000_000n);
    b = await delegatedTenant(pgx, "WooB", 1_000_000n);
    aShop = await connect(a, SHOP, KEY.aShop);
    await connect(a, STORE, KEY.aStore);
    await connect(b, SHOP, KEY.bShop);
  });
  afterAll(async () => {
    await site.close();
    await pgx.close();
  });
  beforeEach(() => {
    site.seen.length = 0;
    site.routes.clear();
    clock = [];
    env = "development";
  });
  /** WooCommerce's own "no such object" answers (spec §3). */
  const noOrder = { status: 404, json: { code: "woocommerce_rest_shop_order_invalid_id" } };
  const noRefund = { status: 404, json: { code: "woocommerce_rest_shop_order_refund_invalid_id" } };

  it("A's reported refund: the order then the refund, by GET, on A's store with A's key, fields named and dp=6; it passes", async () => {
    const s = await started(a, "77");
    const created = await after(s);
    order(SHOP);
    site.routes.set(`${SHOP} ${API}/orders/1001/refunds/77?${REFUND_FIELDS}`, {
      status: 200,
      json: refund(77, created),
    });
    const r = await call(a, refundReq(s));
    expect(r).toMatchObject({
      result: "ok",
      truncated: false,
      context: { reported_object_id: "77" },
      objects: [
        {
          id: "77",
          order_id: "1001",
          order_currency: "EUR",
          amount: "10.490000",
          refunded_payment: true,
          created_gmt: created,
        },
      ],
    });
    const [o] = (
      r as unknown as { objects: { store_date: string; sent_at: string; fetched_at: string }[] }
    ).objects;
    expect(o?.store_date).toMatch(/ GMT$/);
    expect(Date.parse(o?.fetched_at ?? "")).toBeGreaterThanOrEqual(Date.parse(o?.sent_at ?? ""));
    // `sent_at` is read before each request reaches the store and `fetched_at` after its answer
    // (spec §4: the offset is taken from the send, never from the arrival).
    expect(clock).toEqual([0, 1, 1, 2]);
    expect(site.seen.map((x) => [x.method, x.host, x.path])).toEqual([
      ["GET", SHOP, `${API}/orders/1001?_fields=id,currency`],
      ["GET", SHOP, `${API}/orders/1001/refunds/77?${REFUND_FIELDS}`],
    ]);
    for (const x of site.seen) {
      expect(x.headers.authorization).toBe(basic(KEY.aShop));
      expect(x.path).not.toContain("consumer");
    }
    const judged = judgeConnectorRead(refundReq(s).params, r);
    expect(judged).toMatchObject({
      result: "pass",
      evidence: {
        object_id: `${SHOP}/refund/77`,
        matched_by: "reported",
        object_status: "gateway",
      },
    });
    const text = JSON.stringify([r, judged]);
    for (const leak of [CANARY, "ck_", "cs_"]) expect(text).not.toContain(leak);
  });

  it("two orgs, one store: B reads with B's key; A's second store is read on its own host only", async () => {
    const s = await started(b, "77");
    order(SHOP);
    site.routes.set(`${SHOP} ${API}/orders/1001/refunds/77?${REFUND_FIELDS}`, {
      status: 200,
      json: refund(77, await after(s)),
    });
    expect(await call(b, refundReq(s))).toMatchObject({ result: "ok", objects: [{ id: "77" }] });
    expect(site.seen.map((x) => x.headers.authorization)).toEqual([
      basic(KEY.bShop),
      basic(KEY.bShop),
    ]);

    site.seen.length = 0;
    const t = await started(a, "78");
    order(STORE);
    site.routes.set(`${STORE} ${API}/orders/1001/refunds/78?${REFUND_FIELDS}`, {
      status: 200,
      json: refund(78, await after(t)),
    });
    expect(await call(a, refundReq(t, STORE))).toMatchObject({ result: "ok" });
    expect(site.seen.map((x) => [x.host, x.headers.authorization])).toEqual([
      [STORE, basic(KEY.aStore)],
      [STORE, basic(KEY.aStore)],
    ]);
  });

  it("a store the org has no account for is no_credential, and nothing is sent", async () => {
    const s = await started(b, "77");
    expect(await call(b, refundReq(s, STORE))).toEqual({
      result: "unavailable",
      code: "no_credential",
    });
    expect(await call(b, productReq(s, STORE))).toEqual({
      result: "unavailable",
      code: "no_credential",
    });
    expect(site.seen).toEqual([]);
  });

  it("a plan of another form or operation, or another org's action, sends nothing", async () => {
    const s = await started(a, "77");
    const ofB = await started(b, "77");
    const bad: ConnectorReadRequest[] = [
      refundReq(s, "127.0.0.1"),
      refundReq(s, "Shop.Example.com"),
      refundReq(s, "levyrail.com"),
      refundReq(s, "api.levyrail.com"),
      productReq(s, "levyrail-api.onrender.com"),
      refundReq(s, SHOP, "0123"),
      refundReq(s, SHOP, "1/../2"),
      productReq(s, SHOP, "blue--mug"),
      productReq(s, SHOP, "a&status=publish"),
      { ...refundReq(s), operation: "orders" } as unknown as ConnectorReadRequest,
      refundReq(ofB),
    ];
    for (const req of bad)
      expect(await call(a, req)).toEqual({ result: "unavailable", code: "read_failed" });
    expect(site.seen).toEqual([]);
  });

  it("a reported refund id of another form sends nothing at all; the judge says malformed", async () => {
    for (const id of ["012", "abc", "1".repeat(21), "1?x=1", "../2"]) {
      const s = await started(a, id);
      const r = await call(a, refundReq(s));
      expect(r).toMatchObject({ result: "ok", objects: [] });
      expect(judgeConnectorRead(refundReq(s).params, r)).toMatchObject({
        result: "unknown",
        evidence: { error: "malformed", object_id: null },
      });
    }
    expect(site.seen).toEqual([]);
  });

  it("no reported id: the order's list, one page, finds the one refund; two pages or no page count is list_truncated", async () => {
    const s = await started(a, null);
    const created = await after(s);
    order(SHOP);
    const list = `${SHOP} ${API}/orders/1001/refunds?per_page=100&${REFUND_FIELDS}`;
    const answer = (headers: Record<string, string>) => ({
      status: 200,
      json: [refund(81, created), refund(80, created, { amount: "5.000000" })],
      headers,
    });
    site.routes.set(list, answer({ "x-wp-totalpages": "1" }));
    const r = await call(a, refundReq(s));
    expect(r).toMatchObject({ result: "ok", truncated: false });
    expect(judgeConnectorRead(refundReq(s).params, r)).toMatchObject({
      result: "pass",
      evidence: { object_id: `${SHOP}/refund/81`, matched_by: "search" },
    });
    // More than a page's worth, whatever the store says about its pages.
    site.routes.set(list, {
      status: 200,
      json: Array.from({ length: 101 }, (_, i) => refund(200 + i, created, { amount: "1.000000" })),
      headers: { "x-wp-totalpages": "1" },
    });
    expect(await call(a, refundReq(s))).toMatchObject({ result: "ok", truncated: true });
    for (const headers of [{ "x-wp-totalpages": "2" }, {}, { "x-wp-totalpages": ["1", "2"] }]) {
      site.routes.set(list, answer(headers as Record<string, string>));
      const t = await call(a, refundReq(s));
      expect(t).toMatchObject({ result: "ok", truncated: true });
      expect(judgeConnectorRead(refundReq(s).params, t)).toMatchObject({
        result: "unknown",
        evidence: { error: "list_truncated" },
      });
    }
  });

  it("an order the store does not have, or a reported refund of another order: nothing found, never a pass", async () => {
    const s = await started(a, "77");
    site.routes.set(`${SHOP} ${API}/orders/1001?_fields=id,currency`, noOrder);
    const r = await call(a, refundReq(s));
    expect(r).toMatchObject({ result: "unavailable", code: "item_not_found" });
    expect(judgeConnectorRead(refundReq(s).params, r).result).toBe("unknown");
    order(SHOP);
    site.routes.set(`${SHOP} ${API}/orders/1001/refunds/77?${REFUND_FIELDS}`, noRefund);
    const t = await call(a, refundReq(s));
    expect(judgeConnectorRead(refundReq(s).params, t)).toMatchObject({
      result: "unknown",
      evidence: { error: "reported_not_in_payment" },
    });
  });

  it("an order the store does not have is item_not_found in both orgs and on both of A's stores, with or without a reported id; its refunds are not read (#1697)", async () => {
    site.routes.set(`${SHOP} ${API}/orders/1001?_fields=id,currency`, noOrder);
    site.routes.set(`${STORE} ${API}/orders/1001?_fields=id,currency`, noOrder);
    const cases = [
      [a, SHOP, KEY.aShop],
      [a, STORE, KEY.aStore],
      [b, SHOP, KEY.bShop],
    ] as const;
    for (const [t, host, key] of cases) {
      for (const id of ["77", null]) {
        site.seen.length = 0;
        const s = await started(t, id);
        const r = await call(t, refundReq(s, host));
        expect(r).toEqual({ result: "unavailable", code: "item_not_found" });
        expect(judgeConnectorRead(refundReq(s, host).params, r)).toMatchObject({
          result: "unknown",
          evidence: { error: "item_not_found" },
        });
        expect(site.seen.map((x) => [x.host, x.headers.authorization])).toEqual([
          [host, basic(key)],
        ]);
      }
    }
  });

  it("the order's currency is the refund's: another currency is a mismatch", async () => {
    const s = await started(a, "77");
    order(SHOP, "1001", "USD");
    site.routes.set(`${SHOP} ${API}/orders/1001/refunds/77?${REFUND_FIELDS}`, {
      status: 200,
      json: refund(77, await after(s)),
    });
    expect(judgeConnectorRead(refundReq(s).params, await call(a, refundReq(s)))).toMatchObject({
      result: "fail",
      evidence: { failed: "currency" },
    });
  });

  it("an order whose currency is missing or not an upper-case code is read_failed; its refunds are not read", async () => {
    const s = await started(a, "77");
    for (const currency of [undefined, "eur", "EURO", 978]) {
      site.routes.set(`${SHOP} ${API}/orders/1001?_fields=id,currency`, {
        status: 200,
        json: { id: 1001, currency },
      });
      expect(await call(a, refundReq(s))).toEqual({ result: "unavailable", code: "read_failed" });
    }
    expect(site.seen.every((x) => x.path === `${API}/orders/1001?_fields=id,currency`)).toBe(true);
  });

  it("no Date header from the store, or one 8 seconds off, is clock_skew", async () => {
    const s = await started(a, "77");
    const created = await after(s);
    order(SHOP);
    const path = `${SHOP} ${API}/orders/1001/refunds/77?${REFUND_FIELDS}`;
    site.routes.set(path, { status: 200, json: refund(77, created), sendDate: false });
    const judge = async () => judgeConnectorRead(refundReq(s).params, await call(a, refundReq(s)));
    expect(await judge()).toMatchObject({ result: "unknown", evidence: { error: "clock_skew" } });
    // whole seconds in the header: 8 s stays more than 5 s off after the truncation
    const off = new Date(Date.now() + 8_000).toUTCString();
    site.routes.set(path, { status: 200, json: refund(77, created), headers: { date: off } });
    expect(await judge()).toMatchObject({ result: "unknown", evidence: { error: "clock_skew" } });
  });

  it("401 with the store's key code is no_credential; any other 401 or 403 is read_failed; 5xx is provider_unavailable; a redirect is not followed", async () => {
    const s = await started(a, "77");
    const path = `${API}/orders/1001?_fields=id,currency`;
    const cases: [Parameters<typeof site.routes.set>[1], string][] = [
      [{ status: 401, json: { code: "woocommerce_rest_authentication_error" } }, "no_credential"],
      [{ status: 403, json: { code: "woocommerce_rest_cannot_view" } }, "no_credential"],
      [{ status: 403, json: { code: "rest_forbidden_by_firewall" } }, "read_failed"],
      [{ status: 403, text: "<html>blocked</html>" }, "read_failed"],
      [{ status: 401, text: "" }, "read_failed"],
      [{ status: 503, json: {} }, "provider_unavailable"],
      [{ status: 200, text: "not json" }, "read_failed"],
      // A 404 that is not WooCommerce's answer about the order: the plugin is off, or a firewall.
      [{ status: 404, json: { code: "rest_no_route" } }, "read_failed"],
      [{ status: 404, text: "<html>not found</html>" }, "read_failed"],
      [
        { status: 404, json: { code: "woocommerce_rest_shop_order_refund_invalid_id" } },
        "read_failed",
      ],
      [{ redirect: `https://${STORE}${path}` }, "read_failed"],
    ];
    for (const [answer, code] of cases) {
      site.routes.set(`${SHOP} ${path}`, answer);
      expect(await call(a, refundReq(s))).toEqual({ result: "unavailable", code });
    }
    expect(site.seen.every((x) => x.host === SHOP && x.method === "GET")).toBe(true);
  });

  it("a product: by the plan's slug, status=any, fields named, on the store's host; one passes, two are ambiguous", async () => {
    const s = await started(a, "999");
    const created = await after(s);
    const route = `${SHOP} ${API}/products?slug=blue-mug&status=any&${PRODUCT_FIELDS}`;
    const product = (id: number) => ({
      id,
      slug: "blue-mug",
      name: "Blue mug",
      status: "draft",
      type: "simple",
      date_created_gmt: created,
      description: CANARY,
    });
    site.routes.set(route, { status: 200, json: [product(55)], headers: { "x-wp-totalpages": "1" } }); // prettier-ignore
    const r = await call(a, productReq(s));
    expect(site.seen.map((x) => [x.method, x.host, x.path, x.headers.authorization])).toEqual([
      ["GET", SHOP, route.slice(SHOP.length + 1), basic(KEY.aShop)],
    ]);
    const judged = judgeConnectorRead(productReq(s).params, r);
    expect(judged).toMatchObject({
      result: "pass",
      evidence: { object_id: `${SHOP}/product/55`, object_status: "draft" },
    });
    expect(JSON.stringify([r, judged])).not.toContain(CANARY);
    site.routes.set(route, {
      status: 200,
      json: [product(55), product(56)],
      headers: { "x-wp-totalpages": "1" },
    });
    expect(judgeConnectorRead(productReq(s).params, await call(a, productReq(s)))).toMatchObject({
      result: "unknown",
      evidence: { error: "ambiguous" },
    });
    for (const [pages, truncated] of [
      ["0", false],
      ["2", true],
    ] as const) {
      site.routes.set(route, { status: 200, json: [], headers: { "x-wp-totalpages": pages } });
      expect(await call(a, productReq(s))).toMatchObject({ result: "ok", truncated });
    }
  });

  it("a store that resolves to a private address at read time sends nothing; the key never leaves", async () => {
    const s = await started(a, "77");
    order(SHOP);
    env = "production";
    expect(await call(a, refundReq(s))).toEqual({ result: "unavailable", code: "read_failed" });
    expect(await call(a, productReq(s))).toEqual({ result: "unavailable", code: "read_failed" });
    expect(site.seen).toEqual([]);
  });

  it("a revoked account sends nothing and is no_credential; B's account for the same store still reads", async () => {
    const s = await started(a, "77");
    const ofB = await started(b, "77");
    await revokeConnectorAccount(pgx.app, a.org, { userId: a.user, accountId: aShop });
    expect(await call(a, refundReq(s))).toEqual({ result: "unavailable", code: "no_credential" });
    expect(site.seen).toEqual([]);
    order(SHOP);
    await call(b, refundReq(ofB));
    expect(site.seen.map((x) => x.headers.authorization)).toEqual([
      basic(KEY.bShop),
      basic(KEY.bShop),
    ]);
  });
});
