// The four delegated connector types of PR #1122 end to end (F1b §3.2, F1c §4, F1 §5–§6,
// ADR-007): `search_console.submit_sitemap`, `notion.create_page`, `shopify.publish_product` and
// `shopify.publish_article`. Each goes propose (agent key) → approval → execution token → report
// with the external id → the worker's verify job (`connector_read` through the port, a fake
// provider over HTTPS) → the receipt as JSON. Real PostgreSQL; tenants A and B, two Search
// Console sites each, each tenant with its own Notion token and its own shop. Every Notion and
// Shopify account is made as a person makes it: `POST /v1/connectors/accounts` with a session,
// the key checked against the fake provider, whose answer alone decides the Shopify read scopes
// stored with the account (escape #1146, pattern 28).
import { createHash, randomBytes } from "node:crypto";
import { ConnectorAccount } from "@levyrail/contracts/api";
import {
  type ApiKeyScope,
  type ShopifyReadScope,
  actions,
  claimJobs,
  executionTokens,
  oauthBeginConnect,
  oauthCompleteConnect,
  sealConnectorSecret,
  verificationResults,
} from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../../apps/api/src/auth/session-cookie.js";
import { createApp } from "../../apps/api/src/index.js";
import type { KeyCheckGet } from "../../packages/connectors-verified/src/index.js";
import { boundedGet } from "../../packages/bounded-http/src/index.js";
import { type WorkerDeps, runJob } from "../../apps/worker/src/index.js";
import {
  PROVIDER_HOSTS,
  providerLookup,
  startConnectorSite,
} from "../../apps/worker/test/connector-site.js";
import { describePg, queryRows } from "../../packages/db/test/pg.js";
import { json, useApiFixture } from "./api-fixture.js";
import { type F, type Side, agentKey, delegatedWorld, requestToken } from "./delegated.js";

// The values that must never reach the evidence or the receipt.
const SECRET = {
  notionA: "secret_NOTION_TOKEN_OF_A",
  notionB: "secret_NOTION_TOKEN_OF_B",
  shopA: "shpat_SHOP_TOKEN_OF_A",
  shopB: "shpat_SHOP_TOKEN_OF_B",
  scA1: "1//REFRESH_OF_A_SITE_1",
  scA2: "1//REFRESH_OF_A_SITE_2",
  scB1: "1//REFRESH_OF_B_SITE_1",
  scB2: "1//REFRESH_OF_B_SITE_2",
  access: "ya29.ACCESS_TOKEN_OF_GOOGLE",
  client: "CLIENT_SECRET_OF_LEVYRAIL",
};
const SESSION_SECRET = "session-secret-of-the-f1c-e2e".repeat(2);
const GOOGLE = { clientId: "client-id-of-levyrail", clientSecret: SECRET.client };
const SHOP = { A: "a-shop.myshopify.com", B: "b-shop.myshopify.com" } as const;
const SITES = [
  { url: "https://www.example.com/", feed: "https://www.example.com/sitemap.xml" },
  { url: "sc-domain:example.org", feed: "https://shop.example.org/sitemap.xml" },
] as const;
const DATABASE = "59833787-2cf9-4fdf-8782-e53db20768a5";
const BLOG = "841564295";
const TITLE = "Brief: spring campaign";
const PRODUCT_TITLE = "Blue mug of the spring";
const STATUS_VALUE = "Draft-review-xyz";
const LEAKS = [
  ...Object.values(SECRET),
  TITLE,
  PRODUCT_TITLE,
  STATUS_VALUE,
  "PRIVATE BODY",
  "PRIVATE NOTE",
  "PRIVATE-COUNT",
  "www.example.com",
  "example.org",
  "sitemap.xml",
  "myshopify.com",
];
const enc = encodeURIComponent;
const sitemapPath = (s: (typeof SITES)[number]) =>
  `/webmasters/v3/sites/${enc(s.url)}/sitemaps/${enc(s.feed)}`;
const productsPath = (handle: string) =>
  `/admin/api/2025-01/products.json?handle=${handle}&fields=id,handle,title,status,published_at&limit=2`;
const articlesPath = (handle: string) =>
  `/admin/api/2025-01/blogs/${BLOG}/articles.json?handle=${handle}&fields=id,handle,title,blog_id,published_at&limit=2`;

type Type =
  | "search_console.submit_sitemap"
  | "notion.create_page"
  | "shopify.publish_product"
  | "shopify.publish_article";

interface ConnectorItem {
  check: string;
  result: string;
  evidence: Record<string, unknown>;
}
type Receipt = Record<string, unknown> & { snapshot?: Record<string, unknown> };

describePg("F1c and Search Console connector types, propose to receipt (#1122)", () => {
  const fixture = useApiFixture();
  let site: Awaited<ReturnType<typeof startConnectorSite>>;
  const key = { id: "k1", key: randomBytes(32) };
  let n = 0;

  beforeAll(async () => {
    site = await startConnectorSite();
  });
  afterAll(async () => {
    await site.close();
  });
  beforeEach(() => {
    site.seen.length = 0;
    site.routes.clear();
    site.routes.set("oauth2.googleapis.com /token", {
      status: 200,
      json: { access_token: SECRET.access, expires_in: 3599, token_type: "Bearer" },
    });
  });

  const tenantOf = (f: F, side: Side) => (side === "A" ? f.A : f.B);
  const human = (f: F, side: Side) => (side === "A" ? f.keys.humanA : f.keys.humanB);

  /** A signed-in owner of `side`'s org: a person, a user of the org and a live session. */
  const signIn = async (f: F, side: Side) => {
    const t = tenantOf(f, side);
    const name = `${t.org}-${String(++n)}`;
    const ipHmac = createHash("sha256").update(randomBytes(16)).digest("hex");
    const { secret, secretHash } = newSessionSecret();
    const [u] = await queryRows<{ id: string; person: string }>(
      f.pg.admin,
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), ${`${name}@example.com`}) returning id)
          insert into users (id, org_id, display_name, person_id)
          select gen_random_uuid(), ${t.org}::uuid, 'owner', p.id from p
          returning id, person_id as person`,
    );
    if (u === undefined) throw new Error("no user");
    const [session] = await queryRows<{ id: string }>(
      f.pg.admin,
      sql`insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
          select gen_random_uuid(), ${t.org}::uuid, ${u.id}::uuid, ${u.person}::uuid, ${secretHash}, ${ipHmac},
                 x.at, x.at + interval '1 hour' from (select clock_timestamp() as at) x
          returning id`,
    );
    if (session === undefined) throw new Error("no session");
    return {
      userId: u.id,
      sessionId: session.id,
      headers: {
        Cookie: `${SESSION_COOKIE}=${sealSession(SESSION_SECRET, session.id, secret)}`,
        "X-CSRF-Token": csrfToken(SESSION_SECRET, session.id),
      },
    };
  };

  /**
   * The key check's GET as the route's `boundedKeyCheckGet` makes it (one host, no redirect,
   * 1 MiB), to the fake provider's port: the bounded reader with the site's CA and loopback DNS.
   */
  const keyCheckGet: KeyCheckGet = async (host, path, headers) => {
    const r = await boundedGet(
      `https://${host}:${String(site.port)}${path}`,
      {
        devPrivateHosts: new Set<string>(PROVIDER_HOSTS),
        ca: site.ca,
        lookup: providerLookup,
        env: { LEVYRAIL_ENV: "development" },
        allowedHosts: new Set([host]),
        maxRedirects: 0,
        maxBytes: 1024 * 1024,
        headers,
      },
      "application/json",
    );
    if (r.kind === "error")
      return r.error === "http_error" ? { status: r.status, body: null } : "unavailable";
    return { status: r.status, body: JSON.parse(r.body.toString("utf8")) as unknown };
  };

  /**
   * A Notion or Shopify account through the real route `POST /v1/connectors/accounts`, by a
   * signed-in owner of `side`'s org. The route checks the key with one GET to the fake provider
   * and seals it with the worker's key. For Shopify, `grants` is what the fake shop answers for
   * this key: the stored read scopes must be exactly that answer, never a value the test hands
   * to the database. The key check is the one request it makes; it is taken out of `site.seen`,
   * so a case still proves that its read sent nothing.
   */
  const connect = async (
    f: F,
    side: Side,
    provider: "notion" | "shopify",
    secret: string,
    host: string | null = null,
    grants: readonly ShopifyReadScope[] = [],
  ) => {
    const check =
      provider === "shopify"
        ? { host: host ?? "", path: "/admin/oauth/access_scopes.json" }
        : { host: "api.notion.com", path: "/v1/users/me" };
    site.routes.set(`${check.host} ${check.path}`, {
      status: 200,
      json:
        provider === "shopify"
          ? { access_scopes: grants.map((handle) => ({ handle })) }
          : { object: "user", type: "bot", bot: {} },
    });
    const owner = await signIn(f, side);
    const app = createApp({
      db: f.pg.app,
      session: { sessionSecret: SESSION_SECRET },
      connectors: { key, get: keyCheckGet },
    });
    const before = site.seen.length;
    const r = await app.request("/v1/connectors/accounts", {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        provider,
        label: "Main",
        ...(host === null ? {} : { host }),
        secret,
        read_only_confirmed: true,
      }),
    });
    expect(r.status, await r.clone().text()).toBe(201);
    const account = ConnectorAccount.parse(await r.json());
    expect(account).toMatchObject({ provider, host, revoked_at: null });
    // The check was one GET, to this provider's host, with this tenant's own key.
    const asked = site.seen.splice(before);
    expect(asked.map((x) => `${x.method} ${x.host} ${x.path}`)).toEqual([
      `GET ${check.host} ${check.path}`,
    ]);
    const sent =
      provider === "shopify"
        ? asked[0]?.headers["x-shopify-access-token"]
        : asked[0]?.headers.authorization;
    expect(sent).toBe(provider === "shopify" ? secret : `Bearer ${secret}`);
    // Stored as the shop answered: the scopes come from the check (as a set: the database keeps
    // its own order).
    const [row] = await queryRows<{
      org: string;
      user: string;
      scopes: string[] | null;
    }>(
      f.pg.admin,
      sql`select org_id as org, created_by_user_id as "user", read_scopes as scopes
          from connector_accounts where id = ${account.id}::uuid`,
    );
    expect({ ...row, scopes: row?.scopes?.slice().sort() ?? null }).toEqual({
      org: tenantOf(f, side).org,
      user: owner.userId,
      scopes: provider === "shopify" ? [...grants].sort() : null,
    });
  };

  /** A Search Console account as it is stored: through the Google connect flow of a signed-in owner. */
  const connectSearchConsole = async (f: F, side: Side, host: string, secret: string) => {
    const t = tenantOf(f, side);
    const fresh = () => createHash("sha256").update(randomBytes(16)).digest("hex");
    const owner = await signIn(f, side);
    const stateHash = fresh();
    const begun = await oauthBeginConnect(f.pg.app, t.org, {
      userId: owner.userId,
      sessionId: owner.sessionId,
      provider: "google",
      stateHash,
      host,
      ttlSeconds: 600,
    });
    const id = crypto.randomUUID();
    const provider = "search_console";
    const done = await oauthCompleteConnect(f.pg.app, {
      stateHash,
      provider: "google",
      accountId: id,
      orgId: t.org,
      label: host,
      host,
      sealed: sealConnectorSecret(key, { orgId: t.org, accountId: id, provider, host }, secret),
    });
    if (begun !== "begun" || done !== "connected") throw new Error(`connect: ${begun} ${done}`);
  };

  /** Budgets and policies of both tenants, and every account of both (unless `skip` names it). */
  const world = async (f: F, skip: readonly string[] = []) => {
    await delegatedWorld(f);
    const want = (k: string) => !skip.includes(k);
    if (want("notionA")) await connect(f, "A", "notion", SECRET.notionA);
    if (want("notionB")) await connect(f, "B", "notion", SECRET.notionB);
    if (want("shopA"))
      await connect(f, "A", "shopify", SECRET.shopA, SHOP.A, ["read_products", "read_content"]);
    if (want("shopB"))
      await connect(f, "B", "shopify", SECRET.shopB, SHOP.B, ["read_products", "read_content"]);
    const sc = [
      ["scA1", "A", 0],
      ["scA2", "A", 1],
      ["scB1", "B", 0],
      ["scB2", "B", 1],
    ] as const;
    for (const [k, side, i] of sc)
      if (want(k)) await connectSearchConsole(f, side, SITES[i].url, SECRET[k]);
  };

  const payloadOf = (side: Side, type: Type, over: Record<string, unknown> = {}) => {
    const base: Record<Type, Record<string, unknown>> = {
      "search_console.submit_sitemap": { site_url: SITES[0].url, feedpath: SITES[0].feed },
      "notion.create_page": {
        parent: { database_id: DATABASE },
        title: TITLE,
        properties: { Status: STATUS_VALUE },
      },
      "shopify.publish_product": { shop: SHOP[side], handle: "blue-mug", title: PRODUCT_TITLE },
      "shopify.publish_article": {
        shop: SHOP[side],
        blog_id: BLOG,
        handle: "blue-mug",
        title: PRODUCT_TITLE,
      },
    };
    return { ...base[type], ...over };
  };

  const proposeRaw = (f: F, side: Side, type: Type, payload: Record<string, unknown>) =>
    Promise.resolve(
      f.post(
        "/v1/actions",
        agentKey(f, side),
        {
          type,
          payload,
          // A connector call costs nothing (connectors-verified `zeroCostEstimate`).
          estimate: { amount_micros: "0", currency: "USD" },
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        },
        `p-${String(++n)}`,
      ),
    );

  /** Propose → approve (the ALLOW rule is for `custom.*` only) → token. */
  async function started(f: F, side: Side, type: Type, over: Record<string, unknown> = {}) {
    const r = await proposeRaw(f, side, type, payloadOf(side, type, over));
    expect(r.status, `${type} ${JSON.stringify(over)} ${await r.clone().text()}`).toBe(201);
    const id = ((await json(r)) as { action_id: string }).action_id;
    const [row] = await f.pg.admin.select().from(actions).where(eq(actions.id, id));
    expect(row).toMatchObject({
      type,
      executionMode: "delegated",
      plannedChecks: ["connector_read"],
      authorizationStatus: "PENDING",
    });
    const d = await f.decide(human(f, side), id, row?.snapshotHash ?? "");
    expect(d.status).toBe(201);
    const tok = await requestToken(f, side, id, `t-${String(++n)}`);
    expect(tok.status).toBe(201);
    const token = ((await json(tok)) as { execution_token: string }).execution_token;
    const [t] = await f.pg.admin
      .select({ at: executionTokens.issuedAt })
      .from(executionTokens)
      .where(eq(executionTokens.actionId, id));
    if (t === undefined) throw new Error("no token row");
    return { id, token, issued: t.at };
  }
  type Started = Awaited<ReturnType<typeof started>>;

  /** The report with the external id, as the agent sends it. */
  async function reportOf(f: F, side: Side, s: Started, external?: string) {
    const r = await f.post(
      `/v1/actions/${s.id}/result`,
      agentKey(f, side),
      {
        execution_token: s.token,
        outcome: "succeeded",
        ...(external === undefined ? {} : { external_action_id: external }),
        cost: { state: "unknown" },
      },
      `r-${String(++n)}`,
    );
    expect(r.status).toBe(201);
  }

  const workerDeps = (f: F): WorkerDeps => ({
    db: f.pg.worker,
    reader: null as never, // a connector action never reads a CMS
    writer: null as never, // the verify job has no writer
    now: () => new Date(),
    publicCheck: {
      devPrivateHosts: new Set<string>(PROVIDER_HOSTS),
      ca: site.ca,
      lookup: providerLookup,
      env: { LEVYRAIL_ENV: "development" },
    },
    connector: { key, devPort: site.port, google: GOOGLE },
  });

  /** The worker's verify job of this action, claimed and run as the loop runs it. */
  async function verify(f: F, id: string) {
    const claimed = await claimJobs(f.pg.app, new Date(Date.now() + 1_000), 60, 100, ["verify"]);
    const job = claimed.find((j) => j.actionId === id);
    if (job === undefined) throw new Error("no verify job");
    return runJob(workerDeps(f), job);
  }

  const receiptOf = async (f: F, side: Side, id: string) => {
    const t = tenantOf(f, side);
    const k = await f.key(t.org, ["receipts:read"] as ApiKeyScope[], { agentId: t.agent });
    const r = await f.app.request(`/v1/actions/${id}/receipt`, {
      headers: { Authorization: `Bearer ${k}` },
    });
    expect(r.status).toBe(200);
    return { text: await r.clone().text(), body: (await r.json()) as Receipt };
  };

  /** The stored state, the stored evidence and the receipt's `connector_read` item of `id`. */
  async function outcome(f: F, side: Side, id: string) {
    const [row] = await f.pg.admin.select().from(actions).where(eq(actions.id, id));
    const stored = await f.pg.admin
      .select()
      .from(verificationResults)
      .where(eq(verificationResults.actionId, id));
    const receipt = await receiptOf(f, side, id);
    const items = findItems(receipt.body);
    const item = items.find((i) => i.check === "connector_read");
    return {
      status: row?.verificationStatus,
      level: row?.evidenceLevel,
      stored,
      receipt,
      item,
    };
  }

  /** The receipt's check items, wherever the receipt keeps them. */
  const findItems = (body: unknown): ConnectorItem[] => {
    const out: ConnectorItem[] = [];
    const walk = (v: unknown) => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (typeof v === "object" && v !== null) {
        const o = v as Record<string, unknown>;
        if (typeof o.check === "string" && typeof o.evidence === "object")
          out.push(o as unknown as ConnectorItem);
        else Object.values(o).forEach(walk);
      }
    };
    walk(body);
    return out;
  };

  /** Nothing the customer wrote, no token and no customer URL in the evidence or the receipt. */
  // The receipt carries the approved snapshot (`snapshot.content`: the payload the tenant's own
  // human approved, title, handle and URL included) by design; everything else in it, and every
  // stored evidence row, holds none of them. No secret or token is anywhere, snapshot included.
  const expectNoLeak = (o: Awaited<ReturnType<typeof outcome>>, extra: readonly string[] = []) => {
    const body = o.receipt.body;
    const outsideSnapshot = { ...body, snapshot: { ...body.snapshot, content: null } };
    const text = JSON.stringify([o.stored.map((r) => r.evidence), outsideSnapshot]);
    for (const leak of [...LEAKS, ...extra]) expect(text, leak).not.toContain(leak);
    for (const secret of Object.values(SECRET))
      expect(o.receipt.text, secret).not.toContain(secret);
  };

  /** A failure is never VERIFIED: the stored state, the stored result and the receipt agree. */
  const expectNotVerified = (
    o: Awaited<ReturnType<typeof outcome>>,
    want: { result: "fail" | "unknown"; failed?: string; error?: string },
  ) => {
    expect(o.status).not.toBe("VERIFIED");
    expect(o.status).toBe(want.result === "fail" ? "FAILED" : "UNKNOWN");
    expect(o.level).not.toBe("verified");
    expect(o.stored.map((r) => r.result)).toEqual([want.result]);
    expect(o.item?.result).toBe(want.result);
    // The stored evidence names the verifier's own code.
    const stored = (o.stored[0]?.evidence ?? {}) as Record<string, unknown>;
    expect(stored.failed ?? null).toBe(want.failed ?? null);
    expect(stored.error ?? null).toBe(want.error ?? null);
    const ev = o.item?.evidence ?? {};
    expect(ev.verdict).toBe(want.result === "fail" ? "mismatch" : "unknown");
    // The receipt names the same code, never `unrecognised`, for every code.
    expect(ev.failed ?? null).toBe(want.failed ?? null);
    expect(ev.error ?? null).toBe(want.error ?? null);
    expect(JSON.stringify(o.receipt.body)).not.toContain("unrecognised");
    expectNoLeak(o);
  };

  /** `objectId`: the object the independent read must have found, as the verifier keys it. */
  const expectVerified = (
    o: Awaited<ReturnType<typeof outcome>>,
    provider: string,
    objectId: string,
  ) => {
    expect(o.status).toBe("VERIFIED");
    expect(o.level).toBe("verified");
    expect(o.stored.map((r) => [r.check, r.result])).toEqual([["connector_read", "pass"]]);
    expect(o.item).toMatchObject({
      check: "connector_read",
      result: "pass",
      evidence: { provider, verdict: "pass", failed: null, error: null },
    });
    expect(o.item?.evidence.object_id).toBe(objectId);
    expectNoLeak(o);
  };

  // ---- the fake providers ----------------------------------------------------------------------

  const notionPage = (id: string, created: Date, over: Record<string, unknown> = {}) => ({
    object: "page",
    id,
    created_time: created.toISOString(),
    last_edited_time: created.toISOString(),
    archived: false,
    in_trash: false,
    parent: { type: "database_id", database_id: DATABASE },
    properties: {
      Name: { type: "title", title: [{ plain_text: TITLE }] },
      Status: { type: "select", select: { name: STATUS_VALUE } },
      Notes: { type: "rich_text", rich_text: [{ plain_text: "PRIVATE NOTE" }] },
    },
    ...over,
  });
  const servePage = (id: string, page: unknown) =>
    site.routes.set(`api.notion.com /v1/pages/${id}`, { status: 200, json: page });

  /** The first whole second after the token's: a Shopify publication there is after the token. */
  const nextSecond = (issued: Date) => new Date((Math.floor(issued.getTime() / 1000) + 1) * 1000);
  /** Until real time is past `t`: the port treats a later publication as scheduled, not live. */
  const until = async (t: Date) => {
    while (Date.now() <= t.getTime() + 50) await new Promise((r) => setTimeout(r, 50));
  };
  const serveShopify = (
    side: Side,
    type: Type,
    handle: string,
    over: Record<string, unknown> = {},
  ) => {
    const article = type === "shopify.publish_article";
    const object = {
      id: 8800 + ++n,
      handle,
      title: PRODUCT_TITLE,
      ...(article ? { blog_id: Number(BLOG) } : { status: "active" }),
      body_html: "PRIVATE BODY",
      ...over,
    };
    site.routes.set(`${SHOP[side]} ${article ? articlesPath(handle) : productsPath(handle)}`, {
      status: 200,
      json: article ? { articles: [object] } : { products: [object] },
    });
    return object.id;
  };

  const sitemap = (
    s: (typeof SITES)[number],
    submitted: Date,
    over: Record<string, unknown> = {},
  ) => ({
    path: s.feed,
    lastSubmitted: submitted.toISOString(),
    lastDownloaded: new Date(submitted.getTime() + 1000).toISOString(),
    isPending: false,
    isSitemapsIndex: false,
    type: "sitemap",
    warnings: "1",
    errors: "0",
    contents: [{ type: "web", submitted: "PRIVATE-COUNT", indexed: "7" }],
    ...over,
  });
  const serveSitemap = (s: (typeof SITES)[number], body: unknown) =>
    site.routes.set(`searchconsole.googleapis.com ${sitemapPath(s)}`, { status: 200, json: body });

  const pageId = () => crypto.randomUUID();
  const notionSeen = () =>
    site.seen.filter((x) => x.host === "api.notion.com").map((x) => x.headers.authorization);
  const shopSeen = () =>
    site.seen.map((x) => `${x.host} ${String(x.headers["x-shopify-access-token"])}`);
  const refreshSeen = () =>
    site.seen
      .filter((x) => x.host === "oauth2.googleapis.com")
      .map((x) => new URLSearchParams(x.body).get("refresh_token"));

  // ---- notion.create_page ----------------------------------------------------------------------

  it("notion.create_page: the reported page with the approved parent, title and properties is VERIFIED; A and B each read with their own token", async () => {
    const f = fixture();
    await world(f);
    for (const side of ["A", "B"] as const) {
      site.seen.length = 0;
      const s = await started(f, side, "notion.create_page");
      const id = pageId();
      servePage(id, notionPage(id, s.issued));
      await reportOf(f, side, s, id);
      await verify(f, s.id);
      const o = await outcome(f, side, s.id);
      expectVerified(o, "notion", `${id}@${s.issued.toISOString()}`);
      expect(o.item?.evidence.properties_checked).toBe("2");
      expect(notionSeen()).toEqual([`Bearer ${side === "A" ? SECRET.notionA : SECRET.notionB}`]);
      expectNoLeak(o, [side === "A" ? f.B.org : f.A.org]);
    }
  });

  it("notion.create_page: a wrong title, a wrong property or a page older than the token is FAILED with its own code", async () => {
    const f = fixture();
    await world(f);
    const cases: [string, (id: string, issued: Date) => unknown, string][] = [
      [
        "title",
        (id, at) =>
          notionPage(id, at, {
            properties: {
              Name: { type: "title", title: [{ plain_text: "Another title" }] },
              Status: { type: "select", select: { name: STATUS_VALUE } },
            },
          }),
        "title",
      ],
      [
        "properties",
        (id, at) =>
          notionPage(id, at, {
            properties: {
              Name: { type: "title", title: [{ plain_text: TITLE }] },
              Status: { type: "select", select: { name: "Published" } },
            },
          }),
        "properties",
      ],
      [
        "older",
        (id, at) => notionPage(id, new Date(at.getTime() - 3 * 60_000)),
        "object_older_than_token",
      ],
    ];
    for (const [name, page, failed] of cases) {
      const s = await started(f, "A", "notion.create_page");
      const id = pageId();
      servePage(id, page(id, s.issued));
      await reportOf(f, "A", s, id);
      await verify(f, s.id);
      const o = await outcome(f, "A", s.id);
      expect(o.status, name).toBe("FAILED");
      expectNotVerified(o, { result: "fail", failed });
    }
    // A report without the page id: nothing is read, and never a pass.
    site.seen.length = 0;
    const s = await started(f, "A", "notion.create_page");
    const id = pageId();
    servePage(id, notionPage(id, s.issued));
    await reportOf(f, "A", s);
    await verify(f, s.id);
    expectNotVerified(await outcome(f, "A", s.id), {
      result: "unknown",
      error: "reported_missing",
    });
    expect(site.seen).toEqual([]);
  });

  it("notion.create_page: B without a Notion account ends no_credential, never VERIFIED, and A's token is never sent", async () => {
    const f = fixture();
    await world(f, ["notionB"]);
    const s = await started(f, "B", "notion.create_page");
    const id = pageId();
    servePage(id, notionPage(id, s.issued));
    await reportOf(f, "B", s, id);
    await verify(f, s.id);
    const o = await outcome(f, "B", s.id);
    expectNotVerified(o, { result: "unknown", error: "no_credential" });
    expect(site.seen).toEqual([]);
    expectNoLeak(o, [f.A.org]);
  });

  // ---- shopify.publish_product / shopify.publish_article ---------------------------------------

  for (const type of ["shopify.publish_product", "shopify.publish_article"] as const) {
    const provider = "shopify";

    it(`${type}: the live object with the approved handle and title, published after the token, is VERIFIED in each tenant's own shop with its own token`, async () => {
      const f = fixture();
      await world(f);
      for (const side of ["A", "B"] as const) {
        site.seen.length = 0;
        const handle = `ok-${side.toLowerCase()}`;
        const s = await started(f, side, type, { handle });
        const at = nextSecond(s.issued);
        const objectId = serveShopify(side, type, handle, { published_at: at.toISOString() });
        await until(at);
        await reportOf(f, side, s);
        await verify(f, s.id);
        const o = await outcome(f, side, s.id);
        expectVerified(o, provider, `${String(objectId)}@${at.toISOString()}`);
        expect(shopSeen()).toEqual([`${SHOP[side]} ${side === "A" ? SECRET.shopA : SECRET.shopB}`]);
        expectNoLeak(o, [handle]);
      }
    });

    it(`${type}: a wrong title, an object older than the token, a scheduled or an unpublished one is never VERIFIED, each with its own code`, async () => {
      const f = fixture();
      await world(f);
      type Case = [
        string,
        (issued: Date) => Record<string, unknown>,
        { result: "fail" | "unknown"; failed?: string; error?: string },
      ];
      // A product that is not `active` (a draft) is a status mismatch; an article has no status.
      const draft: Case = [
        "draft",
        (at) => ({ published_at: nextSecond(at).toISOString(), status: "draft" }),
        { result: "fail", failed: "status" },
      ];
      const cases: Case[] = [
        [
          "older",
          (at) => ({ published_at: new Date(at.getTime() - 3_600_000).toISOString() }),
          { result: "fail", failed: "object_older_than_token" },
        ],
        [
          "scheduled",
          () => ({ published_at: new Date(Date.now() + 86_400_000).toISOString() }),
          { result: "unknown", error: "not_published" },
        ],
        [
          "unpublished",
          () => ({ published_at: null }),
          { result: "unknown", error: "not_published" },
        ],
        [
          "title",
          (at) => ({ published_at: nextSecond(at).toISOString(), title: "Another title" }),
          { result: "fail", failed: "title" },
        ],
        ...(type === "shopify.publish_product" ? [draft] : []),
      ];
      for (const [name, over, want] of cases) {
        const handle = `case-${name}`;
        const s = await started(f, "A", type, { handle });
        serveShopify("A", type, handle, over(s.issued));
        await until(nextSecond(s.issued));
        await reportOf(f, "A", s);
        await verify(f, s.id);
        const o = await outcome(f, "A", s.id);
        expect(o.status, name).toBe(want.result === "fail" ? "FAILED" : "UNKNOWN");
        expectNotVerified(o, want);
        expectNoLeak(o, [handle]);
      }
    });

    it(`${type}: no scope is scope_missing, with no provider call; B's live account naming A's shop is refused at propose (account_mismatch)`, async () => {
      const f = fixture();
      await world(f, ["shopB"]);
      // B holds read_orders only: neither products nor articles.
      await connect(f, "B", "shopify", SECRET.shopB, SHOP.B, ["read_orders"]);
      const handle = "scoped";
      const s = await started(f, "B", type, { handle });
      serveShopify("B", type, handle, { published_at: nextSecond(s.issued).toISOString() });
      await until(nextSecond(s.issued));
      await reportOf(f, "B", s);
      await verify(f, s.id);
      const o = await outcome(f, "B", s.id);
      expect(o.status).toBe("UNKNOWN");
      expectNotVerified(o, { result: "unknown", error: "scope_missing" });
      expect(site.seen).toEqual([]);

      // A live account of B: B naming A's shop is refused at propose (#1046).
      const refused = await proposeRaw(f, "B", type, payloadOf("A", type, { handle: "x" }));
      expect(refused.status).toBe(422);
      expect(await refused.json()).toMatchObject({ detail: "account_mismatch" });
    });

    it(`${type}: B with no Shopify account at all naming A's shop is accepted at propose, but the read never uses A's account`, async () => {
      const f = fixture();
      await world(f, ["shopB"]);
      const handle = "foreign";
      const s = await started(f, "B", type, { shop: SHOP.A, handle });
      serveShopify("A", type, handle, { published_at: nextSecond(s.issued).toISOString() });
      await until(nextSecond(s.issued));
      await reportOf(f, "B", s);
      await verify(f, s.id);
      const o = await outcome(f, "B", s.id);
      // B has no Shopify account, so there is no credential to read with: never A's.
      expectNotVerified(o, { result: "unknown", error: "no_credential" });
      expect(site.seen).toEqual([]);
      expectNoLeak(o, [handle, f.A.org]);
    });
  }

  // ---- search_console.submit_sitemap -----------------------------------------------------------

  it("search_console.submit_sitemap: each tenant's two sites are VERIFIED, each read with that site's own refresh token", async () => {
    const f = fixture();
    await world(f);
    for (const side of ["A", "B"] as const)
      for (const i of [0, 1] as const) {
        site.seen.length = 0;
        const s = await started(f, side, "search_console.submit_sitemap", {
          site_url: SITES[i].url,
          feedpath: SITES[i].feed,
        });
        const submitted = new Date(s.issued.getTime() + 1000);
        serveSitemap(SITES[i], sitemap(SITES[i], submitted));
        await reportOf(f, side, s);
        await verify(f, s.id);
        const o = await outcome(f, side, s.id);
        // The verifier keys a sitemap by a hash of site and feed path, never the URL itself.
        const key = createHash("sha256").update(`${SITES[i].url}\u0000${SITES[i].feed}`, "utf8");
        expectVerified(o, "search_console", `${key.digest("hex")}@${submitted.toISOString()}`);
        expect(o.item?.evidence).toMatchObject({ errors_count: "0", warnings_count: "1" });
        const own = { A: [SECRET.scA1, SECRET.scA2], B: [SECRET.scB1, SECRET.scB2] }[side][i];
        expect(refreshSeen()).toEqual([own]);
      }
  });

  it("search_console.submit_sitemap: a pending sitemap, or one submitted before the token, is never VERIFIED", async () => {
    const f = fixture();
    await world(f);
    const cases: [
      string,
      (issued: Date) => unknown,
      { result: "fail" | "unknown"; failed?: string; error?: string },
    ][] = [
      [
        "pending",
        (at) => sitemap(SITES[0], new Date(at.getTime() + 1000), { isPending: true }),
        { result: "unknown", error: "pending" },
      ],
      [
        "older",
        (at) => sitemap(SITES[0], new Date(at.getTime() - 3_600_000)),
        { result: "fail", failed: "object_older_than_token" },
      ],
    ];
    for (const [name, body, want] of cases) {
      const s = await started(f, "A", "search_console.submit_sitemap");
      serveSitemap(SITES[0], body(s.issued));
      await reportOf(f, "A", s);
      await verify(f, s.id);
      const o = await outcome(f, "A", s.id);
      expect(o.status, name).toBe(want.result === "fail" ? "FAILED" : "UNKNOWN");
      expectNotVerified(o, want);
    }
  });

  it("search_console.submit_sitemap: B's site without B's account is no_credential, even though A connected that site", async () => {
    const f = fixture();
    await world(f, ["scB2"]);
    const s = await started(f, "B", "search_console.submit_sitemap", {
      site_url: SITES[1].url,
      feedpath: SITES[1].feed,
    });
    serveSitemap(SITES[1], sitemap(SITES[1], new Date(s.issued.getTime() + 1000)));
    await reportOf(f, "B", s);
    await verify(f, s.id);
    const o = await outcome(f, "B", s.id);
    expectNotVerified(o, { result: "unknown", error: "no_credential" });
    expect(site.seen).toEqual([]);
    expectNoLeak(o, [f.A.org]);
  });

  // ---- across tenants --------------------------------------------------------------------------

  it("B reads none of A's receipts, and B's receipts show nothing of A's", async () => {
    const f = fixture();
    await world(f);
    const ids: Record<Side, string[]> = { A: [], B: [] };
    for (const side of ["A", "B"] as const) {
      const s = await started(f, side, "notion.create_page");
      const id = pageId();
      servePage(id, notionPage(id, s.issued));
      await reportOf(f, side, s, id);
      await verify(f, s.id);
      ids[side].push(s.id);
      const sc = await started(f, side, "search_console.submit_sitemap");
      serveSitemap(SITES[0], sitemap(SITES[0], new Date(sc.issued.getTime() + 1000)));
      await reportOf(f, side, sc);
      await verify(f, sc.id);
      ids[side].push(sc.id);
    }
    const bKey = await f.key(f.B.org, ["receipts:read"], { agentId: f.B.agent });
    for (const id of ids.A) {
      const r = await f.app.request(`/v1/actions/${id}/receipt`, {
        headers: { Authorization: `Bearer ${bKey}` },
      });
      expect(r.status).toBe(404);
    }
    for (const id of ids.B) {
      const { text } = await receiptOf(f, "B", id);
      for (const a of [...ids.A, f.A.org, f.A.agent, SECRET.notionA, SECRET.scA1, SECRET.shopA])
        expect(text).not.toContain(a);
    }
  });

  // ---- the receipt's F1c codes -----------------------------------------------------------------
  // Found by this file at c8d30999: the receipt showed `unrecognised` for `title`,
  // `reported_missing` and `scope_missing`, codes the verifier stores and the receipt contract
  // lists. Fixed by #1115 (apps/api/src/receipt-json.ts); these cases keep it fixed.

  const receiptCode = async (f: F, side: Side, id: string) => {
    const o = await outcome(f, side, id);
    expect(o.status).not.toBe("VERIFIED");
    return { failed: o.item?.evidence.failed ?? null, error: o.item?.evidence.error ?? null };
  };

  it("receipt: a Notion page with another title shows failed `title`, not `unrecognised`", async () => {
    const f = fixture();
    await world(f);
    const s = await started(f, "A", "notion.create_page");
    const id = pageId();
    const other = { Name: { type: "title", title: [{ plain_text: "Another title" }] } };
    servePage(id, notionPage(id, s.issued, { properties: other }));
    await reportOf(f, "A", s, id);
    await verify(f, s.id);
    expect(await receiptCode(f, "A", s.id)).toEqual({ failed: "title", error: null });
  });

  it("receipt: a Notion report without the page id shows error `reported_missing`, not `unrecognised`", async () => {
    const f = fixture();
    await world(f);
    const s = await started(f, "A", "notion.create_page");
    await reportOf(f, "A", s);
    await verify(f, s.id);
    expect(await receiptCode(f, "A", s.id)).toEqual({ failed: null, error: "reported_missing" });
  });

  it("receipt: a Shopify read without its scope shows error `scope_missing`, not `unrecognised`", async () => {
    const f = fixture();
    await world(f, ["shopB"]);
    await connect(f, "B", "shopify", SECRET.shopB, SHOP.B, ["read_orders"]);
    const s = await started(f, "B", "shopify.publish_product", { handle: "scoped" });
    await reportOf(f, "B", s);
    await verify(f, s.id);
    expect(await receiptCode(f, "B", s.id)).toEqual({ failed: null, error: "scope_missing" });
  });
});
