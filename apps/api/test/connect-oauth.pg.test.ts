// REAL POSTGRES, ADR-011 §2.5 and §5 test 8 (api-spec §6.6b; F1b §5): the read-only connect
// buttons. Two tenants (A, B), each with its own site, user and session. The providers are fakes
// behind the injected `fetch` and `get`, which record every request. The flow store is a fake of
// C1's functions (issue #953 item 2) with their stated meaning: `find` answers a live, unconsumed
// flow; `complete` consumes it once, refuses a flow whose session is no longer live, and stores
// through the real `connect_connector_account` as the flow's user. Replaced by the real functions
// when they exist; every case here must then stay green unchanged.
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { KeyCheckAnswer } from "@levyrail/connectors-verified";
import {
  type ConnectorKey,
  ConnectorAccountExists,
  connectConnectorAccount,
  connectorSecretFor,
  openConnectorSecret,
  withOrg,
} from "@levyrail/db";
import type { FetchLike } from "@levyrail/oauth-core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type DelegatedTenant,
  delegatedTenant,
} from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import type { ConnectFlowStore, ConnectOutcome } from "../src/routes/connect-oauth.js";
import type { ConnectProvider } from "../src/routes/connect-providers.js";

const SECRET = "s".repeat(40);
const KEY: ConnectorKey = { id: "k1", key: randomBytes(32) };
const ORIGIN = "https://app.levyrail.test";
const CLIENTS = {
  notion: { clientId: "notion-client", clientSecret: "notion-secret-0123456789" },
  shopify: { clientId: "shopify-client", clientSecret: "shopify-secret-0123456789" },
};
const SHOP = "acme.myshopify.com";
const TOKEN = "ntn_GRANTEDtoken0123456789";
const SHOP_TOKEN = "shpat_GRANTEDtoken0123456789";

interface Person {
  cookie: string;
  csrf: string;
  user: string;
  session: string;
}
interface FlowRow {
  orgId: string;
  userId: string;
  sessionId: string;
  provider: ConnectProvider;
  host: string | null;
  expiresAt: number;
  consumed: boolean;
}

describePg("connect buttons (ADR-011 §2.5, real Postgres, fake flow functions)", () => {
  let pgx: FreshPostgres;
  let n = 0;
  let flows = new Map<string, FlowRow>();
  let fetched: { url: string; method: string; body: string | undefined }[] = [];
  let asked: { host: string; path: string }[] = [];
  let grant: Record<string, unknown> = {};
  let tokenStatus = 200;
  let scopes: KeyCheckAnswer = { status: 200, body: { type: "bot" } };
  let logged: unknown[] = [];
  /** What the fake `begin` answers: `not_allowed` stands for a session ended or an org locked. */
  let beginAnswer: "begun" | "not_allowed" = "begun";

  const store: ConnectFlowStore = {
    begin: (f) => {
      if (beginAnswer === "not_allowed") return Promise.resolve("not_allowed");
      flows.set(f.stateHash, {
        orgId: f.orgId,
        userId: f.userId,
        sessionId: f.sessionId,
        provider: f.provider,
        host: f.host,
        expiresAt: Date.now() + f.ttlSeconds * 1000,
        consumed: false,
      });
      return Promise.resolve("begun");
    },
    find: (hash, provider) => {
      const f = flows.get(hash);
      return Promise.resolve(
        f === undefined || f.consumed || f.provider !== provider || f.expiresAt < Date.now()
          ? null
          : { orgId: f.orgId, host: f.host },
      );
    },
    complete: async (input): Promise<ConnectOutcome> => {
      const f = flows.get(input.stateHash);
      if (f === undefined || f.consumed || f.provider !== input.provider) return "flow_invalid";
      if (f.orgId !== input.orgId || f.host !== input.host) return "flow_invalid";
      f.consumed = true;
      const [s] = await queryRows<{ live: boolean }>(
        pgx.admin,
        sql`select (revoked_at is null and expires_at > clock_timestamp()) as live from sessions where id = ${f.sessionId}::uuid`,
      );
      if (s?.live !== true) return "not_allowed";
      try {
        await connectConnectorAccount(pgx.app, f.orgId, {
          id: input.accountId,
          userId: f.userId,
          provider: input.provider,
          label: input.label,
          host: input.host,
          sealed: input.sealed,
        });
      } catch (e) {
        if (e instanceof ConnectorAccountExists) return "connector_exists";
        throw e;
      }
      return "connected";
    },
  };
  const fetch: FetchLike = (url, init) => {
    fetched.push({ url, method: init.method, body: init.body });
    return Promise.resolve({
      status: tokenStatus,
      text: () => Promise.resolve(JSON.stringify(grant)),
    });
  };
  const make = (key: ConnectorKey | null) =>
    createApp({
      db: pgx.app,
      apiKey: { pepper: "p".repeat(32) },
      session: { sessionSecret: SECRET },
      logger: { error: (...a: unknown[]) => void logged.push(a) },
      connectors: {
        key,
        get: (host, path) => {
          asked.push({ host, path });
          return Promise.resolve(scopes);
        },
      },
      connectOAuth: { providers: CLIENTS, flows: store, fetch, appOrigin: ORIGIN },
    });
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = make(KEY);
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(() => {
    flows = new Map();
    fetched = [];
    asked = [];
    grant = { access_token: TOKEN };
    tokenStatus = 200;
    scopes = { status: 200, body: { type: "bot" } };
    logged = [];
    beginAnswer = "begun";
  });

  const signIn = async (t: DelegatedTenant): Promise<Person> => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`p-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id) values (${user}::uuid, ${t.org}::uuid, 'ann', ${personId}::uuid)`,
    );
    await pgx.admin.execute(sql`
      insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select ${id}::uuid, ${t.org}::uuid, ${user}::uuid, ${personId}::uuid, ${secretHash}, ${"0".repeat(64)},
             x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
    return {
      cookie: `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`,
      csrf: csrfToken(SECRET, id),
      user,
      session: id,
    };
  };
  const pair = async () => {
    const k = String(++n);
    const a = await delegatedTenant(pgx, `CoA${k}`, 1_000_000n);
    const b = await delegatedTenant(pgx, `CoB${k}`, 1_000_000n);
    return { a, b, pa: await signIn(a), pb: await signIn(b) };
  };
  const start = (p: Person, provider: string, body?: unknown, on = app) =>
    on.request(`/v1/connectors/oauth/${provider}/start`, {
      method: "POST",
      headers: {
        Cookie: p.cookie,
        "X-CSRF-Token": p.csrf,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  /** Starts a flow and answers its state and the binding cookie of that browser. */
  const begun = async (p: Person, provider: ConnectProvider, body?: unknown) => {
    const r = await start(p, provider, body);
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
  const callback = (provider: string, query: URLSearchParams, cookie: string | null) =>
    app.request(`/v1/connectors/oauth/${provider}/callback?${query.toString()}`, {
      headers: cookie === null ? {} : { Cookie: cookie },
    });
  const landed = (r: Response) => {
    expect(r.status).toBe(303);
    // Every answer clears the binding cookie.
    expect(r.headers.get("Set-Cookie")).toMatch(/^__Host-levyrail_oauth=; Path=\/; Max-Age=0;/);
    return (r.headers.get("Location") ?? "").replace(ORIGIN, "");
  };
  const accounts = (t: DelegatedTenant) =>
    queryRows<{ provider: string; host: string | null; label: string; created_by_user_id: string }>(
      pgx.admin,
      sql`select provider, host, label, created_by_user_id from connector_accounts where org_id = ${t.org}::uuid and revoked_at is null`,
    );

  it("Notion: start gives the consent page; the callback stores A's sealed token, and B has nothing", async () => {
    const { a, b, pa } = await pair();
    const { state, cookie, authorize_url } = await begun(pa, "notion");
    const u = new URL(authorize_url);
    expect(u.origin + u.pathname).toBe("https://api.notion.com/v1/oauth/authorize");
    expect(Object.fromEntries(u.searchParams)).toEqual({
      client_id: "notion-client",
      response_type: "code",
      owner: "user",
      // configured, never from Host
      redirect_uri: `${ORIGIN}/v1/connectors/oauth/notion/callback`,
      state,
    });
    const r = await callback("notion", new URLSearchParams({ code: "c1", state }), cookie);
    expect(landed(r)).toBe("/connectors?connected=notion");
    // one token exchange to Notion's fixed host, then the read-only check of a pasted key
    expect(fetched.map((f) => [f.method, f.url])).toEqual([
      ["POST", "https://api.notion.com/v1/oauth/token"],
    ]);
    expect(asked).toEqual([{ host: "api.notion.com", path: "/v1/users/me" }]);
    expect(await accounts(a)).toEqual([
      { provider: "notion", host: null, label: "Notion", created_by_user_id: pa.user },
    ]);
    expect(await accounts(b)).toEqual([]);
    // The token is stored sealed for A only, and opens to what Notion granted.
    const sealed = await withOrg(pgx.app, a.org, (tx) => connectorSecretFor(tx, "notion"));
    expect(sealed).not.toBeNull();
    if (sealed !== null)
      expect(
        openConnectorSecret(
          KEY,
          { orgId: a.org, accountId: sealed.accountId, provider: "notion", host: null },
          sealed.sealed,
        ),
      ).toBe(TOKEN);
    expect(await withOrg(pgx.app, b.org, (tx) => connectorSecretFor(tx, "notion"))).toBeNull();
    expect(JSON.stringify(logged)).not.toContain(TOKEN);
  });

  it("A's flow completed in B's browser, with no cookie, or a second time: nothing is stored", async () => {
    const { a, b, pa, pb } = await pair();
    const flowA = await begun(pa, "notion");
    const flowB = await begun(pb, "notion");
    const q = new URLSearchParams({ code: "c1", state: flowA.state });
    for (const cookie of [flowB.cookie, null, "__Host-levyrail_oauth=short"])
      expect(landed(await callback("notion", q, cookie))).toBe("/connectors?error=oauth_failed");
    expect(fetched).toEqual([]); // refused before any call to the provider
    expect(await accounts(a)).toEqual([]);
    expect(await accounts(b)).toEqual([]);
    expect(landed(await callback("notion", q, flowA.cookie))).toBe("/connectors?connected=notion");
    // used once: the same state again is refused and calls nobody
    fetched = [];
    expect(landed(await callback("notion", q, flowA.cookie))).toBe(
      "/connectors?error=oauth_failed",
    );
    expect(fetched).toEqual([]);
    expect(await accounts(b)).toEqual([]);
  });

  it("a flow whose session was revoked between start and callback stores nothing", async () => {
    const { a, pa } = await pair();
    const { state, cookie } = await begun(pa, "notion");
    await pgx.admin.execute(
      sql`update sessions set revoked_at = clock_timestamp() where id = ${pa.session}::uuid`,
    );
    const r = await callback("notion", new URLSearchParams({ code: "c1", state }), cookie);
    expect(landed(r)).toBe("/connectors?error=oauth_failed");
    expect(await accounts(a)).toEqual([]);
  });

  it("the person said no, the provider refused the code, or it is down: the closed codes", async () => {
    const { pa } = await pair();
    let f = await begun(pa, "notion");
    expect(
      landed(
        await callback(
          "notion",
          new URLSearchParams({ error: "access_denied", state: f.state }),
          f.cookie,
        ),
      ),
    ).toBe("/connectors?error=oauth_denied");
    f = await begun(pa, "notion");
    tokenStatus = 400;
    expect(
      landed(
        await callback("notion", new URLSearchParams({ code: "c", state: f.state }), f.cookie),
      ),
    ).toBe("/connectors?error=oauth_failed");
    f = await begun(pa, "notion");
    tokenStatus = 503;
    expect(
      landed(
        await callback("notion", new URLSearchParams({ code: "c", state: f.state }), f.cookie),
      ),
    ).toBe("/connectors?error=provider_unavailable");
  });

  it("an expiring grant or one with a refresh token is not stored (ADR-011 §2.5)", async () => {
    const { a, pa } = await pair();
    for (const extra of [{ refresh_token: "r" }, { expires_in: 3600 }]) {
      grant = { access_token: TOKEN, ...extra };
      const f = await begun(pa, "notion");
      const r = await callback(
        "notion",
        new URLSearchParams({ code: "c", state: f.state }),
        f.cookie,
      );
      expect(landed(r)).toBe("/connectors?error=oauth_failed");
    }
    expect(asked).toEqual([]);
    expect(await accounts(a)).toEqual([]);
  });

  it("Shopify: the shop of the flow, a good HMAC, read_orders only; a write scope is refused", async () => {
    const { a, pa } = await pair();
    grant = { access_token: SHOP_TOKEN, scope: "read_orders" };
    scopes = { status: 200, body: { access_scopes: [{ handle: "read_orders" }] } };
    let f = await begun(pa, "shopify", { shop: SHOP });
    const u = new URL(f.authorize_url);
    expect(u.origin + u.pathname).toBe(`https://${SHOP}/admin/oauth/authorize`);
    expect(u.searchParams.get("scope")).toBe("read_orders");
    // another shop than the flow's, a bad HMAC: refused before the exchange
    const other = shopifyQuery({ code: "c", shop: "evil.myshopify.com", state: f.state });
    expect(landed(await callback("shopify", other, f.cookie))).toBe(
      "/connectors?error=oauth_failed",
    );
    const forged = shopifyQuery({ code: "c", shop: SHOP, state: f.state }, "wrong-secret");
    expect(landed(await callback("shopify", forged, f.cookie))).toBe(
      "/connectors?error=oauth_failed",
    );
    expect(fetched).toEqual([]);
    // a grant that can write
    scopes = {
      status: 200,
      body: { access_scopes: [{ handle: "read_orders" }, { handle: "write_orders" }] },
    };
    const good = shopifyQuery({ code: "c", shop: SHOP, state: f.state });
    expect(landed(await callback("shopify", good, f.cookie))).toBe(
      "/connectors?error=scope_refused",
    );
    expect(await accounts(a)).toEqual([]);
    // read only: stored for the shop
    scopes = { status: 200, body: { access_scopes: [{ handle: "read_orders" }] } };
    f = await begun(pa, "shopify", { shop: SHOP });
    fetched = [];
    const ok = shopifyQuery({ code: "c", shop: SHOP, state: f.state });
    expect(landed(await callback("shopify", ok, f.cookie))).toBe("/connectors?connected=shopify");
    expect(fetched.map((x) => x.url)).toEqual([`https://${SHOP}/admin/oauth/access_token`]);
    expect(await accounts(a)).toEqual([
      { provider: "shopify", host: SHOP, label: SHOP, created_by_user_id: pa.user },
    ]);
  });

  it("start: a provider that is off or unknown is 404; shop is Shopify's; a live account is 409; no key is 503", async () => {
    const { pa } = await pair();
    expect((await start(pa, "stripe")).status).toBe(404);
    expect((await start(pa, "webflow")).status).toBe(404);
    const off = createApp({
      db: pgx.app,
      apiKey: { pepper: "p".repeat(32) },
      session: { sessionSecret: SECRET },
      connectors: { key: KEY, get: () => Promise.resolve(scopes) },
      connectOAuth: {
        providers: { notion: CLIENTS.notion },
        flows: store,
        fetch,
        appOrigin: ORIGIN,
      },
    });
    expect((await start(pa, "shopify", { shop: SHOP }, off)).status).toBe(404);
    expect((await start(pa, "shopify")).status).toBe(400);
    expect((await start(pa, "notion", { shop: SHOP })).status).toBe(400);
    expect((await start(pa, "shopify", { shop: "acme.example.com" })).status).toBe(400);
    expect((await start(pa, "notion", { extra: 1 })).status).toBe(400);
    expect((await start(pa, "notion", undefined, make(null))).status).toBe(503);
    const f = await begun(pa, "notion");
    landed(await callback("notion", new URLSearchParams({ code: "c", state: f.state }), f.cookie));
    const again = await start(pa, "notion");
    expect(again.status).toBe(409);
    expect(flows.size).toBe(1); // no flow for a refused start
  });

  it("start needs the session and its CSRF header; a key is never enough", async () => {
    const { pa } = await pair();
    const noCsrf = await app.request("/v1/connectors/oauth/notion/start", {
      method: "POST",
      headers: { Cookie: pa.cookie },
    });
    expect(noCsrf.status).toBe(403);
    expect(
      (await app.request("/v1/connectors/oauth/notion/start", { method: "POST" })).status,
    ).toBe(401);
    expect(flows.size).toBe(0);
  });

  it("start: a flow the database refuses to begin is 403 account_locked and opens nothing", async () => {
    const { pa } = await pair();
    beginAnswer = "not_allowed";
    const r = await start(pa, "notion");
    expect(r.status).toBe(403);
    expect(((await r.json()) as { code: string }).code).toBe("account_locked");
    expect(r.headers.get("Set-Cookie")).toBeNull();
    expect(flows.size).toBe(0);
  });
});
