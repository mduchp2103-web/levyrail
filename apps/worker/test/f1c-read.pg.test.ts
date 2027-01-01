// REAL POSTGRES + a local HTTPS server as the providers: the F1c reads of the worker's
// `connector_read` port (docs/debut/f1c-notion-shopify-content-spec.md §4, §5; F1 §5c): the page
// an agent created in Notion, and the product or article it published in Shopify. Tenants A, B
// and C, each with its own accounts, its own shop and its own granted scopes.
import { randomBytes } from "node:crypto";
import type { ConnectorRead, ConnectorReadRequest } from "@levyrail/connectors-verified";
import {
  type ConnectorProvider,
  type ShopifyReadScope,
  connectConnectorAccount,
  reportExecutionResult,
  sealConnectorSecret,
  withOrg,
} from "@levyrail/db";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { hex } from "../../../packages/db/test/action-fixtures.js";
import {
  type DelegatedTenant,
  type StartedAction,
  delegatedTenant,
  startDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { checkConnector, connectorRequest } from "../src/verify/connector-check.js";
import { connectorReadPort } from "../src/verify/connector-read.js";
import {
  type Answer,
  PROVIDER_HOSTS,
  providerLookup,
  startConnectorSite,
} from "./connector-site.js";

const PAGE = "0f1e2d3c-4b5a-4978-8695-a4b3c2d1e0f9";
const DATABASE = "11111111-2222-4333-8444-555555555555";
const PARENT_PAGE = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const NOW = new Date("2099-06-01T12:00:00.000Z");

describePg("connector_read port: F1c reads (real Postgres, fake providers)", () => {
  let pgx: FreshPostgres;
  let site: Awaited<ReturnType<typeof startConnectorSite>>;
  let a: DelegatedTenant;
  let b: DelegatedTenant;
  let c: DelegatedTenant;
  const key = { id: "k1", key: randomBytes(32) };
  const SECRET = { a: "SECRET_OF_A", b: "SECRET_OF_B", c: "SECRET_OF_C" };

  const deps = (over: Record<string, unknown> = {}) => ({
    db: pgx.worker,
    key,
    devPort: site.port,
    now: () => NOW,
    read: {
      devPrivateHosts: new Set<string>(PROVIDER_HOSTS),
      ca: site.ca,
      lookup: providerLookup,
      env: { LEVYRAIL_ENV: "development" },
      timeoutMs: 1500,
    },
    ...over,
  });
  const connect = async (
    t: DelegatedTenant,
    provider: ConnectorProvider,
    secret: string,
    host: string | null = null,
    readScopes: readonly ShopifyReadScope[] | null = null,
  ) => {
    const id = crypto.randomUUID();
    return connectConnectorAccount(pgx.app, t.org, {
      id,
      userId: t.user,
      provider,
      label: "Main",
      host,
      readScopes,
      sealed: sealConnectorSecret(key, { orgId: t.org, accountId: id, provider, host }, secret),
    });
  };
  const call = (
    t: DelegatedTenant,
    req: ConnectorReadRequest,
    over: Record<string, unknown> = {},
  ): Promise<ConnectorRead<unknown>> =>
    (connectorReadPort(deps(over), t.org) as (r: ConnectorReadRequest) => Promise<ConnectorRead<unknown>>)(req); // prettier-ignore
  const code = async (t: DelegatedTenant, req: ConnectorReadRequest) => {
    const r = await call(t, req);
    return r.result === "unavailable" ? r.code : "ok";
  };
  /** A started action of `t` whose agent reported `externalActionId`. */
  const reported = async (t: DelegatedTenant, externalActionId: string | null) => {
    const s = await startDelegated(pgx.app, t, t.keys[0]);
    if (externalActionId !== null)
      await withOrg(pgx.app, t.org, (tx) =>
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
    return s;
  };
  const createdParams = {
    provider: "notion",
    parent: { kind: "database", id: DATABASE },
    title: "Launch plan",
    properties: { Status: { kind: "string", value: "Draft" } },
  } as const;
  const createdReq = (s: StartedAction): ConnectorReadRequest => ({
    provider: "notion",
    operation: "created_page",
    params: createdParams,
    action_id: s.action,
  });
  const rich = (t: string) => [{ plain_text: t }];
  const page = (over: Record<string, unknown> = {}) => ({
    object: "page",
    id: PAGE,
    created_time: "2099-05-31T10:00:00.000Z",
    last_edited_time: "2099-05-31T10:05:00.000Z",
    archived: false,
    in_trash: false,
    parent: { type: "database_id", database_id: DATABASE },
    properties: {
      Name: { type: "title", title: rich("Launch plan") },
      Status: { type: "select", select: { name: "Draft" } },
      Notes: { type: "rich_text", rich_text: rich("PRIVATE NOTE") },
    },
    ...over,
  });
  const contentReq = (
    s: StartedAction,
    shop: string,
    kind: "product" | "article" = "product",
    over: Record<string, unknown> = {},
  ): ConnectorReadRequest => ({
    provider: "shopify",
    operation: "content",
    params: {
      provider: "shopify",
      shop,
      kind,
      blog_id: kind === "article" ? "77" : null,
      handle: "blue-mug",
      title: "Blue mug",
      ...over,
    },
    action_id: s.action,
  });
  const refundReq = (s: StartedAction, shop: string): ConnectorReadRequest => ({
    provider: "shopify",
    operation: "refunds_for_order",
    params: { provider: "shopify", shop, order: { id: "4501" }, amount_minor: "1050", currency: "USD" }, // prettier-ignore
    action_id: s.action,
  });
  const PRODUCTS = "/admin/api/2025-01/products.json?handle=blue-mug&fields=id,handle,title,status,published_at&limit=2"; // prettier-ignore
  const ARTICLES = "/admin/api/2025-01/blogs/77/articles.json?handle=blue-mug&fields=id,handle,title,blog_id,published_at&limit=2"; // prettier-ignore
  const REFUNDS = "/admin/api/2025-01/orders/4501/refunds.json?limit=250";
  const product = (over: Record<string, unknown> = {}) => ({
    id: 8801,
    handle: "blue-mug",
    title: "Blue mug",
    status: "active",
    published_at: "2099-05-31T12:00:00+02:00",
    body_html: "PRIVATE BODY",
    vendor: "PRIVATE VENDOR",
    ...over,
  });

  beforeAll(async () => {
    pgx = await freshPostgres();
    site = await startConnectorSite();
    a = await delegatedTenant(pgx, "F1cA", 1_000_000n);
    b = await delegatedTenant(pgx, "F1cB", 1_000_000n);
    c = await delegatedTenant(pgx, "F1cC", 1_000_000n);
    await connect(a, "notion", SECRET.a);
    await connect(b, "notion", SECRET.b);
    await connect(a, "shopify", SECRET.a, "a-shop.myshopify.com", ["read_products", "read_content"]); // prettier-ignore
    await connect(b, "shopify", SECRET.b, "b-shop.myshopify.com", ["read_orders", "read_content"]);
    // Connected before scopes were stored, or with none: no scope at all.
    await connect(c, "shopify", SECRET.c, "evil.myshopify.com");
  });
  afterAll(async () => {
    await site.close();
    await pgx.close();
  });
  beforeEach(() => {
    site.seen.length = 0;
    site.routes.clear();
  });

  it("Notion: the reported page is read by its id with the org's own token; only the parent, the times, the title and the planned properties come back", async () => {
    // Reported without dashes, in upper case: one page, one spelling in the request.
    const s = await reported(a, PAGE.replace(/-/g, "").toUpperCase());
    site.routes.set(`api.notion.com /v1/pages/${PAGE}`, { status: 200, json: page() });
    const r = await call(a, createdReq(s));
    expect(r).toMatchObject({ result: "ok", truncated: false });
    expect(r.result === "ok" ? r.objects : null).toEqual([
      {
        id: PAGE,
        parent: { kind: "database", id: DATABASE },
        created_time: "2099-05-31T10:00:00.000Z",
        archived: false,
        in_trash: false,
        title: "Launch plan",
        properties: { Status: { kind: "string", value: "Draft" } },
      },
    ]);
    expect(site.seen.map((x) => `${x.method} ${x.host} ${x.path}`)).toEqual([
      `GET api.notion.com /v1/pages/${PAGE}`,
    ]);
    expect(site.seen[0]?.headers.authorization).toBe(`Bearer ${SECRET.a}`);
    expect(site.seen[0]?.headers["notion-version"]).toBe("2022-06-28");
    expect(JSON.stringify(r)).not.toContain("PRIVATE NOTE");

    // B's action with the same reported id is read with B's token; a page under a page.
    const sb = await reported(b, PAGE);
    site.routes.set(`api.notion.com /v1/pages/${PAGE}`, {
      status: 200,
      json: page({
        parent: { type: "page_id", page_id: PARENT_PAGE.replace(/-/g, "") },
        in_trash: undefined,
        archived: true,
        properties: { title: { type: "title", title: [...rich("Launch "), ...rich("plan")] } },
      }),
    });
    expect(await call(b, createdReq(sb))).toMatchObject({
      objects: [
        {
          parent: { kind: "page", id: PARENT_PAGE },
          archived: true,
          in_trash: false,
          title: "Launch plan",
          properties: {},
        },
      ],
    });
    expect(site.seen[1]?.headers.authorization).toBe(`Bearer ${SECRET.b}`);
    // A's action through B's port is not B's action.
    expect(await code(b, createdReq(s))).toBe("read_failed");
    expect(site.seen).toHaveLength(2);
  });

  it("Notion: no reported id, or one that is not a page id, sends nothing; a 404 is no object; a broken page is read_failed", async () => {
    for (const id of [null, "not-a-page-id", `${PAGE}/../../users`, "re_123"]) {
      const s = await reported(a, id);
      expect(await call(a, createdReq(s))).toMatchObject({ result: "ok", objects: [] });
    }
    expect(site.seen).toEqual([]);

    const s = await reported(a, PAGE);
    expect(await call(a, createdReq(s))).toMatchObject({ result: "ok", objects: [] }); // 404
    const outcome = async (answer: Answer) => {
      site.routes.set(`api.notion.com /v1/pages/${PAGE}`, answer);
      return code(a, createdReq(s));
    };
    const broken = (over: Record<string, unknown>): Answer => ({ status: 200, json: page(over) });
    expect(await outcome(broken({}))).toBe("ok");
    expect(await outcome(broken({ id: "page-1" }))).toBe("read_failed");
    expect(await outcome(broken({ created_time: "yesterday" }))).toBe("read_failed");
    expect(await outcome(broken({ created_time: undefined }))).toBe("read_failed");
    expect(await outcome(broken({ archived: undefined }))).toBe("read_failed");
    expect(await outcome(broken({ archived: "false" }))).toBe("read_failed");
    // A parent that is neither a page nor a database, or whose id is not one.
    expect(await outcome(broken({ parent: { type: "workspace", workspace: true } }))).toBe("read_failed"); // prettier-ignore
    expect(await outcome(broken({ parent: { type: "block_id", block_id: DATABASE } }))).toBe("read_failed"); // prettier-ignore
    expect(await outcome(broken({ parent: { type: "page_id", database_id: DATABASE } }))).toBe("read_failed"); // prettier-ignore
    expect(await outcome(broken({ parent: { type: "database_id", database_id: "db" } }))).toBe("read_failed"); // prettier-ignore
    expect(await outcome(broken({ parent: undefined }))).toBe("read_failed");
    // No title property, or two: which text is the title is not the port's to guess.
    expect(await outcome(broken({ properties: { Status: page().properties.Status } }))).toBe("read_failed"); // prettier-ignore
    expect(await outcome(broken({ properties: { A: page().properties.Name, B: page().properties.Name } }))).toBe("read_failed"); // prettier-ignore
    expect(await outcome({ status: 401, json: {} })).toBe("no_credential");
    expect(await outcome({ status: 503, text: "down" })).toBe("provider_unavailable");
    expect(await outcome({ redirect: "/v1/pages/other" })).toBe("read_failed");
    expect(site.seen.every((x) => x.method === "GET" && x.host === "api.notion.com")).toBe(true);
  });

  it("Shopify: a product and an article are read by handle in the account's shop only; nothing but the judged fields comes back", async () => {
    const s = await reported(a, null);
    site.routes.set(`a-shop.myshopify.com ${PRODUCTS}`, {
      status: 200,
      json: { products: [product()] },
    });
    const r = await call(a, contentReq(s, "a-shop.myshopify.com"));
    expect(r.result === "ok" ? r.objects : null).toEqual([
      {
        id: "8801",
        handle: "blue-mug",
        title: "Blue mug",
        status: "active",
        blog_id: null,
        published_at: "2099-05-31T10:00:00.000Z",
      },
    ]);
    expect(site.seen.map((x) => `${x.method} ${x.host} ${x.path}`)).toEqual([
      `GET a-shop.myshopify.com ${PRODUCTS}`,
    ]);
    expect(site.seen[0]?.headers["x-shopify-access-token"]).toBe(SECRET.a);
    expect(site.seen[0]?.headers.authorization).toBeUndefined();
    for (const leak of ["PRIVATE BODY", "PRIVATE VENDOR"]) expect(JSON.stringify(r)).not.toContain(leak); // prettier-ignore

    // A publication later than the read is scheduled, not live; at the very moment it is live.
    const at = async (published_at: unknown) => {
      site.routes.set(`a-shop.myshopify.com ${PRODUCTS}`, {
        status: 200,
        json: { products: [product({ published_at })] },
      });
      const out = await call(a, contentReq(s, "a-shop.myshopify.com"));
      return out.result === "ok" ? (out.objects[0] as { published_at: unknown }).published_at : out.code; // prettier-ignore
    };
    expect(await at("2099-06-01T12:00:01Z")).toBeNull();
    expect(await at("2099-06-01T12:00:00Z")).toBe("2099-06-01T12:00:00.000Z");
    expect(await at(null)).toBeNull();
    expect(await at(undefined)).toBeNull();
    expect(await at("next week")).toBe("read_failed");
    expect(await at(1_800_000_000)).toBe("read_failed");

    // The article of blog 77; a blog that is not the shop's is a 404: no object.
    site.seen.length = 0;
    expect(await call(a, contentReq(s, "a-shop.myshopify.com", "article"))).toMatchObject({
      result: "ok",
      objects: [],
    });
    site.routes.set(`a-shop.myshopify.com ${ARTICLES}`, {
      status: 200,
      json: {
        articles: [
          { id: 9901, blog_id: 77, handle: "blue-mug", title: "Blue mug", published_at: null, body_html: "PRIVATE BODY" }, // prettier-ignore
          { id: 9902, blog_id: 77, handle: "blue-mug", title: "Twin", published_at: "2099-05-01T00:00:00Z" }, // prettier-ignore
        ],
      },
    });
    const two = await call(a, contentReq(s, "a-shop.myshopify.com", "article"));
    // Two under one handle are both given: the judge calls that a broken answer.
    expect(two.result === "ok" ? two.objects : null).toEqual([
      { id: "9901", handle: "blue-mug", title: "Blue mug", status: null, blog_id: "77", published_at: null }, // prettier-ignore
      { id: "9902", handle: "blue-mug", title: "Twin", status: null, blog_id: "77", published_at: "2099-05-01T00:00:00.000Z" }, // prettier-ignore
    ]);
    expect(site.seen.map((x) => `${x.host} ${x.path}`)).toEqual([
      `a-shop.myshopify.com ${ARTICLES}`,
      `a-shop.myshopify.com ${ARTICLES}`,
    ]);
    expect(JSON.stringify(two)).not.toContain("PRIVATE BODY");
  });

  it("Shopify scopes: each type reads only with its own stored scope; none stored is none granted; nothing is sent", async () => {
    const sa = await reported(a, null);
    const sb = await reported(b, null);
    const sc = await reported(c, null);
    // A holds read_products and read_content, not read_orders.
    expect(await code(a, refundReq(sa, "a-shop.myshopify.com"))).toBe("scope_missing");
    // B holds read_orders and read_content, not read_products: one scope does not stand for another.
    expect(await code(b, contentReq(sb, "b-shop.myshopify.com", "product"))).toBe("scope_missing");
    // C's account has no stored scope: every type.
    expect(await code(c, refundReq(sc, "evil.myshopify.com"))).toBe("scope_missing");
    for (const kind of ["product", "article"] as const)
      expect(await code(c, contentReq(sc, "evil.myshopify.com", kind))).toBe("scope_missing");
    // The shop is checked first: another tenant's shop is never a question of scope.
    expect(await code(b, contentReq(sb, "a-shop.myshopify.com"))).toBe("account_mismatch");
    expect(await code(a, contentReq(sa, "b-shop.myshopify.com"))).toBe("account_mismatch");
    expect(site.seen).toEqual([]);

    // With the scope, each reads its own shop with its own token.
    expect(await code(b, refundReq(sb, "b-shop.myshopify.com"))).toBe("ok");
    expect(await code(b, contentReq(sb, "b-shop.myshopify.com", "article"))).toBe("ok");
    expect(await code(a, contentReq(sa, "a-shop.myshopify.com", "article"))).toBe("ok");
    expect(site.seen.map((x) => `${x.host} ${x.path} ${String(x.headers["x-shopify-access-token"])}`)).toEqual([
      `b-shop.myshopify.com ${REFUNDS} ${SECRET.b}`,
      `b-shop.myshopify.com ${ARTICLES} ${SECRET.b}`,
      `a-shop.myshopify.com ${ARTICLES} ${SECRET.a}`,
    ]); // prettier-ignore
  });

  it("Shopify: a plan that is not a handle, a blog id or a kind sends nothing; a broken answer is read_failed", async () => {
    const s = await reported(a, null);
    const shop = "a-shop.myshopify.com";
    for (const over of [
      { handle: "blue-mug&fields=body_html" },
      { handle: "../orders" },
      { handle: "Blue-Mug" },
      { handle: "" },
      { handle: "a".repeat(256) },
      { kind: "page" },
      { kind: "order" },
    ])
      expect(await code(a, contentReq(s, shop, "product", over)), JSON.stringify(over)).toBe("read_failed"); // prettier-ignore
    for (const blog_id of [null, "0", "77/../1", "77?x=1", "1".repeat(21)])
      expect(await code(a, contentReq(s, shop, "article", { blog_id }))).toBe("read_failed");
    expect(site.seen).toEqual([]);

    const outcome = async (json: unknown) => {
      site.routes.set(`${shop} ${PRODUCTS}`, { status: 200, json });
      return code(a, contentReq(s, shop));
    };
    expect(await outcome({ products: [] })).toBe("ok");
    expect(await outcome({ products: {} })).toBe("read_failed");
    expect(await outcome({ articles: [product()] })).toBe("read_failed");
    expect(await outcome([product()])).toBe("read_failed");
    for (const over of [{ id: null }, { id: 1.5 }, { handle: 7 }, { title: null }, { status: undefined }])
      expect(await outcome({ products: [product(over)] }), JSON.stringify(over)).toBe("read_failed"); // prettier-ignore
    // An article needs its blog.
    site.routes.set(`${shop} ${ARTICLES}`, {
      status: 200,
      json: { articles: [{ id: 1, handle: "blue-mug", title: "Blue mug", published_at: null }] },
    });
    expect(await code(a, contentReq(s, shop, "article"))).toBe("read_failed");
    site.routes.set(`${shop} ${PRODUCTS}`, { status: 403, json: {} });
    expect(await code(a, contentReq(s, shop))).toBe("no_credential");
    site.routes.set(`${shop} ${PRODUCTS}`, { redirect: "https://evil.myshopify.com/steal" });
    expect(await code(a, contentReq(s, shop))).toBe("read_failed");
    expect(site.seen.every((x) => x.method === "GET" && x.host === shop)).toBe(true);
  });

  it("the check end to end: the plan's shape picks the read and the judge; the evidence holds no title, property or handle", async () => {
    const now = () => NOW;
    // The four plans of the two providers, each with its own operation.
    const operations = [
      { provider: "notion", page: { id: "p" }, properties: {} },
      createdParams,
      refundReq(await reported(b, null), "b-shop.myshopify.com").params,
      contentReq(await reported(a, null), "a-shop.myshopify.com").params,
    ].map((p) => connectorRequest(p, "action")?.operation);
    expect(operations).toEqual(["page", "created_page", "refunds_for_order", "content"]);

    const s = await reported(a, PAGE);
    const port = connectorReadPort(deps(), a.org);
    site.routes.set(`api.notion.com /v1/pages/${PAGE}`, { status: 200, json: page() });
    const created = await checkConnector(createdParams, s.action, port, now);
    expect(created).toMatchObject({
      check: "connector_read",
      result: "pass",
      evidence: { provider: "notion", verdict: "pass", error: null },
    });
    site.routes.set(`api.notion.com /v1/pages/${PAGE}`, {
      status: 200,
      json: page({ in_trash: true }),
    });
    expect(await checkConnector(createdParams, s.action, port, now)).toMatchObject({
      result: "fail",
      evidence: { failed: "status" },
    });
    // An action whose agent reported nothing: no read, and never a pass.
    const silent = await reported(a, null);
    expect(await checkConnector(createdParams, silent.action, port, now)).toMatchObject({
      result: "unknown",
      evidence: { error: "reported_missing" },
    });

    const params = contentReq(s, "a-shop.myshopify.com").params;
    site.routes.set(`a-shop.myshopify.com ${PRODUCTS}`, {
      status: 200,
      json: { products: [product()] },
    });
    const published = await checkConnector(params, s.action, port, now);
    expect(published).toMatchObject({
      result: "pass",
      evidence: { provider: "shopify", verdict: "pass", object_id: "8801@2099-05-31T10:00:00.000Z" }, // prettier-ignore
    });
    site.routes.set(`a-shop.myshopify.com ${PRODUCTS}`, {
      status: 200,
      json: { products: [product({ published_at: "2099-07-01T00:00:00Z" })] },
    });
    expect(await checkConnector(params, s.action, port, now)).toMatchObject({
      result: "unknown",
      evidence: { error: "not_published", object_id: null },
    });
    // B lacks the scope: unknown, never a pass.
    const sb = await reported(b, null);
    const portB = connectorReadPort(deps(), b.org);
    expect(
      await checkConnector(contentReq(sb, "b-shop.myshopify.com").params, sb.action, portB, now),
    ).toMatchObject({ result: "unknown", evidence: { error: "scope_missing" } });
    const text = JSON.stringify([created.evidence, published.evidence]);
    for (const leak of ["Launch plan", "Draft", "blue-mug", "Blue mug", ...Object.values(SECRET)])
      expect(text).not.toContain(leak);
  });
});
