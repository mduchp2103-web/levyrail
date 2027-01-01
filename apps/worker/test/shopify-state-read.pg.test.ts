// REAL POSTGRES + a local HTTPS server as Shopify: the worker's `content_state` read (ADR-020 §3.2,
// amendment A2), the read-back of `shopify.unpublish_product` and `shopify.unpublish_article`. The
// object by id, and the time of its latest `unpublished` event, the `Link` header followed to the
// end. Tenants A, B and C, each with its own shop and its own granted scopes.
import { randomBytes } from "node:crypto";
import type { ConnectorRead, ConnectorReadRequest } from "@levyrail/connectors-verified";
import {
  type ConnectorProvider,
  type ShopifyReadScope,
  connectConnectorAccount,
  sealConnectorSecret,
} from "@levyrail/db";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type DelegatedTenant,
  type StartedAction,
  delegatedTenant,
  startDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { checkConnector, connectorRequest } from "../src/verify/connector-check.js";
import { SHOPIFY_EVENT_PAGES, connectorReadPort } from "../src/verify/connector-read.js";
import {
  type Answer,
  PROVIDER_HOSTS,
  providerLookup,
  startConnectorSite,
} from "./connector-site.js";

const API = "/admin/api/2025-01";
const FIELDS = "id,subject_id,subject_type,verb,created_at";
const PRODUCT = `${API}/products/8801.json?fields=id,status,published_at`;
const ARTICLE = `${API}/blogs/77/articles/5501.json?fields=id,blog_id,published_at`;
const PRODUCT_EVENTS = `${API}/products/8801/events.json`;
const SHOP_EVENTS = `${API}/events.json`;
const PRODUCT_FIRST = `${PRODUCT_EVENTS}?verb=unpublished&limit=250&fields=${FIELDS}`;
const ARTICLE_FIRST = `${SHOP_EVENTS}?filter=Article&verb=unpublished&limit=250&fields=${FIELDS}`;
const next = (path: string, info: string) => `${path}?limit=250&fields=${FIELDS}&page_info=${info}`;
const link = (shop: string, path: string, info: string) => ({
  link: `<https://${shop}${path}?limit=250&page_info=${info}>; rel="next"`,
});

describePg("connector_read port: Shopify content_state (real Postgres, fake Shopify)", () => {
  let pgx: FreshPostgres;
  let site: Awaited<ReturnType<typeof startConnectorSite>>;
  let a: DelegatedTenant;
  let b: DelegatedTenant;
  let c: DelegatedTenant;
  const key = { id: "k1", key: randomBytes(32) };
  const SECRET = { a: "SECRET_OF_A", b: "SECRET_OF_B", c: "SECRET_OF_C" };
  const SHOP = { a: "a-shop.myshopify.com", b: "b-shop.myshopify.com" };

  const deps = () => ({
    db: pgx.worker,
    key,
    devPort: site.port,
    read: {
      devPrivateHosts: new Set<string>(PROVIDER_HOSTS),
      ca: site.ca,
      lookup: providerLookup,
      env: { LEVYRAIL_ENV: "development" },
      timeoutMs: 1500,
    },
  });
  const connect = async (
    t: DelegatedTenant,
    provider: ConnectorProvider,
    secret: string,
    host: string,
    readScopes: readonly ShopifyReadScope[] | null,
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
  const call = (t: DelegatedTenant, req: ConnectorReadRequest): Promise<ConnectorRead<unknown>> =>
    (connectorReadPort(deps(), t.org) as (r: ConnectorReadRequest) => Promise<ConnectorRead<unknown>>)(req); // prettier-ignore
  const code = async (t: DelegatedTenant, req: ConnectorReadRequest) => {
    const r = await call(t, req);
    return r.result === "unavailable" ? r.code : "ok";
  };
  const params = (shop: string, kind: "product" | "article" = "product", over = {}) => ({
    provider: "shopify" as const,
    shop,
    kind,
    blog_id: kind === "article" ? "77" : null,
    id: kind === "article" ? "5501" : "8801",
    ...over,
  });
  const req = (
    s: StartedAction,
    shop: string,
    kind: "product" | "article" = "product",
    over = {},
  ): ConnectorReadRequest => ({
    provider: "shopify",
    operation: "content_state",
    params: params(shop, kind, over),
    action_id: s.action,
  });
  const event = (subject: number, created_at: unknown, over = {}) => ({
    id: Math.floor(Math.random() * 1e9),
    subject_id: subject,
    subject_type: "Product",
    verb: "unpublished",
    created_at,
    body: "PRIVATE BODY",
    ...over,
  });
  const draft = (over = {}) => ({
    product: { id: 8801, status: "draft", published_at: null, title: "PRIVATE TITLE", ...over },
  });

  beforeAll(async () => {
    pgx = await freshPostgres();
    site = await startConnectorSite();
    a = await delegatedTenant(pgx, "StateA", 1_000_000n);
    b = await delegatedTenant(pgx, "StateB", 1_000_000n);
    c = await delegatedTenant(pgx, "StateC", 1_000_000n);
    await connect(a, "shopify", SECRET.a, SHOP.a, ["read_products", "read_content"]);
    await connect(b, "shopify", SECRET.b, SHOP.b, ["read_orders", "read_content"]);
    await connect(c, "shopify", SECRET.c, "c-shop.myshopify.com", null);
  });
  afterAll(async () => {
    await site.close();
    await pgx.close();
  });
  beforeEach(() => {
    site.seen.length = 0;
    site.routes.clear();
  });

  it("a product: read by id in the account's shop, its events followed to the end; the latest unpublish in UTC, nothing else kept", async () => {
    const s = await startDelegated(pgx.app, a, a.keys[0]);
    site.routes.set(`${SHOP.a} ${PRODUCT}`, { status: 200, json: draft() });
    site.routes.set(`${SHOP.a} ${PRODUCT_FIRST}`, {
      status: 200,
      json: { events: [event(8801, "2099-05-31T12:00:00+02:00")] },
      headers: link(SHOP.a, PRODUCT_EVENTS, "p2"),
    });
    site.routes.set(`${SHOP.a} ${next(PRODUCT_EVENTS, "p2")}`, {
      status: 200,
      json: { events: [event(8801, "2099-06-01T09:30:00-01:00"), event(8801, "2099-05-01T00:00:00Z")] }, // prettier-ignore
    });
    const r = await call(a, req(s, SHOP.a));
    expect(r).toMatchObject({ result: "ok", truncated: false });
    expect(r.result === "ok" ? r.objects : null).toEqual([
      {
        id: "8801",
        blog_id: null,
        status: "draft",
        published_at: null,
        unpublished_at: "2099-06-01T10:30:00.000Z",
      },
    ]);
    expect(site.seen.map((x) => `${x.method} ${x.host} ${x.path}`)).toEqual([
      `GET ${SHOP.a} ${PRODUCT}`,
      `GET ${SHOP.a} ${PRODUCT_FIRST}`,
      `GET ${SHOP.a} ${next(PRODUCT_EVENTS, "p2")}`,
    ]);
    expect(site.seen.every((x) => x.headers["x-shopify-access-token"] === SECRET.a)).toBe(true);
    expect(JSON.stringify(r)).not.toMatch(/PRIVATE/);

    // No event at all is no time, never a pass; a publication time is given as Shopify gives it.
    site.routes.set(`${SHOP.a} ${PRODUCT}`, {
      status: 200,
      json: draft({ status: "active", published_at: "2099-07-01T00:00:00Z" }),
    });
    site.routes.set(`${SHOP.a} ${PRODUCT_FIRST}`, { status: 200, json: { events: [] } });
    expect(await call(a, req(s, SHOP.a))).toMatchObject({
      objects: [
        { status: "active", published_at: "2099-07-01T00:00:00.000Z", unpublished_at: null },
      ],
    });
    // A product that is not there: no object, and no events are asked for.
    site.routes.delete(`${SHOP.a} ${PRODUCT}`);
    site.seen.length = 0;
    expect(await call(a, req(s, SHOP.a))).toMatchObject({ result: "ok", objects: [] });
    expect(site.seen).toHaveLength(1);
  });

  it("an article: the shop's Article events, matched to this article by id", async () => {
    const s = await startDelegated(pgx.app, b, b.keys[0]);
    site.routes.set(`${SHOP.b} ${ARTICLE}`, {
      status: 200,
      json: { article: { id: 5501, blog_id: 77, published_at: null, body_html: "PRIVATE BODY" } },
    });
    const ev = (id: number, at: string) => event(id, at, { subject_type: "Article" });
    site.routes.set(`${SHOP.b} ${ARTICLE_FIRST}`, {
      status: 200,
      json: { events: [ev(5501, "2099-05-31T10:00:00Z"), ev(9999, "2099-06-01T11:00:00Z")] },
      headers: link(SHOP.b, SHOP_EVENTS, "q2"),
    });
    site.routes.set(`${SHOP.b} ${next(SHOP_EVENTS, "q2")}`, {
      status: 200,
      json: { events: [ev(5501, "2099-05-31T11:00:00Z"), ev(5502, "2099-06-01T12:00:00Z")] },
    });
    const r = await call(b, req(s, SHOP.b, "article"));
    expect(r.result === "ok" ? r.objects : null).toEqual([
      { id: "5501", blog_id: "77", status: null, published_at: null, unpublished_at: "2099-05-31T11:00:00.000Z" }, // prettier-ignore
    ]);
    expect(site.seen.every((x) => x.headers["x-shopify-access-token"] === SECRET.b)).toBe(true);
    // This article's id under another type is a broken answer, not another subject to skip.
    site.routes.set(`${SHOP.b} ${ARTICLE_FIRST}`, {
      status: 200,
      json: { events: [ev(5501, "2099-05-31T10:00:00Z"), event(5501, "2099-06-01T11:00:00Z", { subject_type: "Page" })] }, // prettier-ignore
    });
    expect(await code(b, req(s, SHOP.b, "article"))).toBe("read_failed");
    // B has no read_products: its product read is refused before any request.
    site.seen.length = 0;
    expect(await code(b, req(s, SHOP.b))).toBe("scope_missing");
    expect(site.seen).toEqual([]);
  });

  it("only the account's shop, its scopes and well-formed ids; another org's action is not read", async () => {
    const s = await startDelegated(pgx.app, a, a.keys[0]);
    expect(await code(a, req(s, SHOP.b))).toBe("account_mismatch");
    expect(await code(b, req(s, SHOP.b, "article"))).toBe("read_failed");
    const sc = await startDelegated(pgx.app, c, c.keys[0]);
    expect(await code(c, req(sc, "c-shop.myshopify.com"))).toBe("scope_missing");
    for (const over of [{ id: "08801" }, { id: "1/../2" }, { id: "" }, { blog_id: "77" }])
      expect(await code(a, req(s, SHOP.a, "product", over))).toBe("read_failed");
    for (const over of [{ blog_id: null }, { blog_id: "7?x=1" }])
      expect(await code(a, req(s, SHOP.a, "article", over))).toBe("read_failed");
    expect(site.seen).toEqual([]);
  });

  it("a list not read to the end, or a broken answer, is never 'no event'", async () => {
    const s = await startDelegated(pgx.app, a, a.keys[0]);
    site.routes.set(`${SHOP.a} ${PRODUCT}`, { status: 200, json: draft() });
    const events = async (answer: Answer) => {
      site.routes.set(`${SHOP.a} ${PRODUCT_FIRST}`, answer);
      return code(a, req(s, SHOP.a));
    };
    const ok = (list: unknown[], headers?: Record<string, string>): Answer => ({
      status: 200,
      json: { events: list },
      ...(headers === undefined ? {} : { headers }),
    });
    expect(await events(ok([]))).toBe("ok");
    expect(await events({ status: 404, json: {} })).toBe("read_failed");
    expect(await events({ status: 429, json: {} })).toBe("read_failed");
    expect(await events({ status: 403, json: {} })).toBe("no_credential");
    expect(await events({ status: 503, text: "down" })).toBe("provider_unavailable");
    expect(await events({ status: 200, json: {} })).toBe("read_failed");
    expect(await events(ok([event(8801, "yesterday")]))).toBe("read_failed");
    expect(await events(ok([event(8801, "2099-05-01T00:00:00Z", { verb: "published" })]))).toBe("read_failed"); // prettier-ignore
    expect(await events(ok([event(8802, "2099-05-01T00:00:00Z")]))).toBe("read_failed");
    expect(await events(ok([event(8801, "2099-05-01T00:00:00Z", { subject_type: "Article" })]))).toBe("read_failed"); // prettier-ignore
    // The page a next link would name answers, so a link that is followed shows in what is sent.
    const P2 = `${SHOP.a} ${next(PRODUCT_EVENTS, "p2")}`;
    site.routes.set(P2, ok([event(8801, "2099-06-01T08:00:00Z")]));
    const refused = async (header: string) => {
      site.seen.length = 0;
      const out = await events(ok([], { link: header }));
      return [out, site.seen.length];
    };
    const at = (u: string, rel = 'rel="next"') => `<${u}>; ${rel}`;
    const url = (over = {}) => {
      const o = { scheme: "https", host: SHOP.a, path: PRODUCT_EVENTS, info: "p2", ...over };
      return `${o.scheme}://${o.host}${o.path}?limit=250&page_info=${o.info}`;
    };
    // Another path, another host, plain http, a cursor that is not one, no URL, two next links,
    // a header that names `next` without a usable entry: broken, and the next page is never read.
    for (const header of [
      at(url({ path: `${API}/orders.json` })),
      at(url({ host: "b-shop.myshopify.com" })),
      at(url({ host: "evil.example" })),
      at(url({ scheme: "http" })),
      at(url({ info: "p2/../x" })),
      at(url().replace("page_info=p2", "cursor=p2")),
      '<not a url>; rel="next"',
      `${at(url())}, ${at(url({ info: "p3" }))}`,
      at(url(), "rel=nextpage"),
    ])
      expect(await refused(header)).toEqual(["read_failed", 2]);
    // The second page missing is broken too.
    site.routes.delete(P2);
    expect(await refused(at(url()))).toEqual(["read_failed", 3]);
    site.routes.set(P2, ok([event(8801, "2099-06-01T08:00:00Z")]));
    // A next link however Shopify spells it is followed: commas in its URL, other parameters,
    // `rel` in any case or among other tokens, next to a previous link.
    const latest = async (header: string) => {
      site.routes.set(`${SHOP.a} ${PRODUCT_FIRST}`, ok([], { link: header }));
      const out = await call(a, req(s, SHOP.a));
      return out.result === "ok" ? (out.objects[0] as { unpublished_at: unknown }).unpublished_at : out.code; // prettier-ignore
    };
    for (const header of [
      at(url().replace("limit=250", `limit=250&fields=${FIELDS}`)),
      at(url(), 'rel="next"; title="more"'),
      at(url(), 'REL="NEXT"'),
      at(url(), "rel=next"),
      at(url(), 'rel="previous next"'),
      `${at(url({ info: "p0" }), 'rel="previous"')}, ${at(url())}`,
    ])
      expect(await latest(header)).toBe("2099-06-01T08:00:00.000Z");
    // A previous page only is the end of the list.
    expect(await latest(at(url({ info: "p0" }), 'rel="previous"'))).toBeNull();
    // A full page with no next link (a repeated header is dropped by the reader): not the end.
    const full = Array.from({ length: 250 }, () => event(8801, "2099-05-01T00:00:00Z"));
    site.routes.set(`${SHOP.a} ${PRODUCT_FIRST}`, ok(full));
    expect(await call(a, req(s, SHOP.a))).toMatchObject({ result: "ok", truncated: true });
    site.routes.set(`${SHOP.a} ${PRODUCT_FIRST}`, ok(full.slice(1)));
    expect(await call(a, req(s, SHOP.a))).toMatchObject({ result: "ok", truncated: false });

    // More pages than the cap: truncated, never "no event".
    for (let i = 1; i <= SHOPIFY_EVENT_PAGES; i++)
      site.routes.set(`${SHOP.a} ${next(PRODUCT_EVENTS, `p${String(i)}`)}`, ok([], link(SHOP.a, PRODUCT_EVENTS, `p${String(i + 1)}`))); // prettier-ignore
    site.routes.set(`${SHOP.a} ${PRODUCT_FIRST}`, ok([], link(SHOP.a, PRODUCT_EVENTS, "p1")));
    site.seen.length = 0;
    expect(await call(a, req(s, SHOP.a))).toMatchObject({ result: "ok", truncated: true });
    expect(site.seen).toHaveLength(1 + SHOPIFY_EVENT_PAGES);

    // A broken object is read_failed, before its events.
    for (const p of [draft({ id: "x" }), draft({ status: null }), draft({ published_at: "soon" }), {}])
      expect(await (site.routes.set(`${SHOP.a} ${PRODUCT}`, { status: 200, json: p }), code(a, req(s, SHOP.a)))).toBe("read_failed"); // prettier-ignore
  });

  it("the check: an undo's plan reads content_state and is judged as an unpublish, by the token's second", async () => {
    const publish = { provider: "shopify", shop: SHOP.a, kind: "product", blog_id: null, handle: "blue-mug", title: "Blue mug" }; // prettier-ignore
    expect([publish, params(SHOP.a)].map((p) => connectorRequest(p, "x")?.operation)).toEqual([
      "content",
      "content_state",
    ]);
    const s = await startDelegated(pgx.app, a, a.keys[0]);
    const port = connectorReadPort(deps(), a.org);
    const now = () => new Date();
    site.routes.set(`${SHOP.a} ${PRODUCT}`, { status: 200, json: draft() });
    site.routes.set(`${SHOP.a} ${PRODUCT_FIRST}`, { status: 200, json: { events: [] } });
    const first = await call(a, req(s, SHOP.a));
    const token = Date.parse(first.result === "ok" ? first.context.token_issued_at : "");
    const at = (ms: number) => new Date(Math.floor(token / 1000) * 1000 + ms).toISOString();
    const judged = async (when: string | null) => {
      site.routes.set(`${SHOP.a} ${PRODUCT_FIRST}`, {
        status: 200,
        json: { events: when === null ? [] : [event(8801, when)] },
      });
      return checkConnector(params(SHOP.a), s.action, port, now);
    };
    expect(await judged(at(2000))).toMatchObject({
      check: "connector_read",
      result: "pass",
      evidence: { provider: "shopify", verdict: "pass", object_id: `8801@${at(2000)}` },
    });
    expect(await judged(null)).toMatchObject({ result: "unknown", evidence: { error: "no_unpublish_event" } }); // prettier-ignore
    expect(await judged(at(500))).toMatchObject({ result: "unknown", evidence: { error: "same_second_as_token" } }); // prettier-ignore
    expect(await judged(at(-1000))).toMatchObject({ result: "fail", evidence: { failed: "object_older_than_token" } }); // prettier-ignore
  });
});
