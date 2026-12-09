// REAL POSTGRES, ADR-011 §2.5 (api-spec §6.6b): the connect buttons on the real flow functions of
// migration 0083 (`dbConnectFlowStore`). Two tenants (A, B), each with its own site, user, session
// and Shopify shop. The providers are fakes behind the injected `fetch` and `get`.
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { KeyCheckAnswer } from "@levyrail/connectors-verified";
import {
  type ConnectorKey,
  connectorSecretFor,
  openConnectorSecret,
  sealConnectorSecret,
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
import { dbConnectFlowStore } from "../src/db-connect-flow-store.js";
import { createApp } from "../src/index.js";
import type { ConnectFlowStore } from "../src/routes/connect-oauth.js";
import type { ConnectProvider } from "../src/routes/connect-providers.js";

const SECRET = "s".repeat(40);
const KEY: ConnectorKey = { id: "k1", key: randomBytes(32) };
const ORIGIN = "https://app.levyrail.test";
const CLIENTS = {
  notion: { clientId: "notion-client", clientSecret: "notion-secret-0123456789" },
  shopify: { clientId: "shopify-client", clientSecret: "shopify-secret-0123456789" },
};
const TOKEN = "ntn_GRANTEDtoken0123456789";
const SHOP_TOKEN = "shpat_GRANTEDtoken0123456789";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

interface Person {
  cookie: string;
  csrf: string;
  user: string;
  session: string;
}
interface Signed {
  t: DelegatedTenant;
  p: Person;
  shop: string;
}

describePg("connect buttons on the real flow functions (ADR-011 §2.5, migration 0083)", () => {
  let pgx: FreshPostgres;
  let n = 0;
  let fetched: string[] = [];
  let grant: Record<string, unknown> = {};
  let scopes: KeyCheckAnswer = { status: 200, body: { type: "bot" } };
  /** Run inside `begin`, before the real call: the race between the gate and the flow. */
  let beforeBegin: (orgId: string) => Promise<void> = () => Promise.resolve();
  let store: ConnectFlowStore;
  let app: ReturnType<typeof createApp>;

  const fetch: FetchLike = (url, init) => {
    fetched.push(`${init.method} ${url}`);
    return Promise.resolve({ status: 200, text: () => Promise.resolve(JSON.stringify(grant)) });
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    store = dbConnectFlowStore(pgx.app);
    const racing: ConnectFlowStore = {
      begin: async (f) => {
        await beforeBegin(f.orgId);
        return store.begin(f);
      },
      find: (h, p) => store.find(h, p),
      complete: (i) => store.complete(i),
    };
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: "p".repeat(32) },
      session: { sessionSecret: SECRET },
      connectors: { key: KEY, get: () => Promise.resolve(scopes) },
      connectOAuth: { providers: CLIENTS, flows: racing, fetch, appOrigin: ORIGIN },
    });
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(() => {
    fetched = [];
    grant = { access_token: TOKEN };
    scopes = { status: 200, body: { type: "bot" } };
    beforeBegin = () => Promise.resolve();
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
  const pair = async (): Promise<[Signed, Signed]> => {
    const k = String(++n);
    const one = async (side: string): Promise<Signed> => {
      const t = await delegatedTenant(pgx, `CdB${side}${k}`, 1_000_000n);
      return { t, p: await signIn(t), shop: `shop-${side.toLowerCase()}${k}.myshopify.com` };
    };
    return [await one("A"), await one("B")];
  };
  const start = (p: Person, provider: ConnectProvider, body?: unknown) =>
    app.request(`/v1/connectors/oauth/${provider}/start`, {
      method: "POST",
      headers: {
        Cookie: p.cookie,
        "X-CSRF-Token": p.csrf,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const begun = async (s: Signed, provider: ConnectProvider) => {
    const r = await start(s.p, provider, provider === "shopify" ? { shop: s.shop } : undefined);
    expect(r.status).toBe(200);
    const { authorize_url } = (await r.json()) as { authorize_url: string };
    const state = new URL(authorize_url).searchParams.get("state") ?? "";
    return { state, cookie: `__Host-levyrail_oauth=${state}` };
  };
  const query = (provider: ConnectProvider, state: string, shop?: string) => {
    if (provider === "notion") return new URLSearchParams({ code: "c", state });
    const params = new URLSearchParams({ code: "c", shop: shop ?? "", state });
    const msg = [...params.keys()]
      .sort()
      .map((k) => `${k}=${params.get(k) ?? ""}`)
      .join("&");
    params.set(
      "hmac",
      createHmac("sha256", CLIENTS.shopify.clientSecret).update(msg).digest("hex"),
    );
    return params;
  };
  const callback = async (provider: ConnectProvider, q: URLSearchParams, cookie: string) => {
    const r = await app.request(`/v1/connectors/oauth/${provider}/callback?${q.toString()}`, {
      headers: { Cookie: cookie },
    });
    expect(r.status).toBe(303);
    return (r.headers.get("Location") ?? "").replace(ORIGIN, "");
  };
  const accounts = (t: DelegatedTenant) =>
    queryRows<{ provider: string; host: string | null; created_by_user_id: string }>(
      pgx.admin,
      sql`select provider, host, created_by_user_id from connector_accounts
          where org_id = ${t.org}::uuid and revoked_at is null order by provider`,
    );
  const flowsOf = async (t: DelegatedTenant) => {
    const [r] = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from oauth_flows where org_id = ${t.org}::uuid`,
    );
    return r?.n;
  };
  const opens = async (t: DelegatedTenant, provider: ConnectProvider, host: string | null) => {
    const s = await withOrg(pgx.app, t.org, (tx) => connectorSecretFor(tx, provider));
    if (s === null) return null;
    return openConnectorSecret(
      KEY,
      { orgId: t.org, accountId: s.accountId, provider, host },
      s.sealed,
    );
  };

  it("start → callback stores each org's account, for its own shop, sealed for that org only", async () => {
    const [a, b] = await pair();
    const na = await begun(a, "notion");
    expect(await callback("notion", query("notion", na.state), na.cookie)).toBe(
      "/connectors?connected=notion",
    );
    grant = { access_token: SHOP_TOKEN };
    scopes = { status: 200, body: { access_scopes: [{ handle: "read_orders" }] } };
    const sa = await begun(a, "shopify");
    const sb = await begun(b, "shopify");
    expect(await callback("shopify", query("shopify", sb.state, b.shop), sb.cookie)).toBe(
      "/connectors?connected=shopify",
    );
    expect(await callback("shopify", query("shopify", sa.state, a.shop), sa.cookie)).toBe(
      "/connectors?connected=shopify",
    );
    expect(fetched).toContain(`POST https://${a.shop}/admin/oauth/access_token`);
    expect(fetched).toContain(`POST https://${b.shop}/admin/oauth/access_token`);
    expect(await accounts(a.t)).toEqual([
      { provider: "notion", host: null, created_by_user_id: a.p.user },
      { provider: "shopify", host: a.shop, created_by_user_id: a.p.user },
    ]);
    expect(await accounts(b.t)).toEqual([
      { provider: "shopify", host: b.shop, created_by_user_id: b.p.user },
    ]);
    expect(await opens(a.t, "notion", null)).toBe(TOKEN);
    expect(await opens(a.t, "shopify", a.shop)).toBe(SHOP_TOKEN);
    expect(await opens(b.t, "shopify", b.shop)).toBe(SHOP_TOKEN);
    expect(await opens(b.t, "notion", null)).toBeNull();
    // A's secret does not open as B's (the seal binds the org).
    const s = await withOrg(pgx.app, a.t.org, (tx) => connectorSecretFor(tx, "shopify"));
    expect(s).not.toBeNull();
    if (s !== null)
      expect(
        openConnectorSecret(
          KEY,
          { orgId: b.t.org, accountId: s.accountId, provider: "shopify", host: a.shop },
          s.sealed,
        ),
      ).toBeNull();
  });

  it("a state of org A never completes into org B", async () => {
    const [a, b] = await pair();
    const fa = await begun(a, "notion");
    // B's browser with A's state: the binding cookie is not A's.
    const fb = await begun(b, "notion");
    expect(await callback("notion", query("notion", fa.state), fb.cookie)).toBe(
      "/connectors?error=oauth_failed",
    );
    // The flow names A; storing it for B is refused by the database and leaves the flow good.
    const accountId = randomUUID();
    await expect(
      store.complete({
        stateHash: sha(fa.state),
        provider: "notion",
        accountId,
        orgId: b.t.org,
        label: "Notion",
        host: null,
        sealed: sealConnectorSecret(
          KEY,
          { orgId: b.t.org, accountId, provider: "notion", host: null },
          TOKEN,
        ),
      }),
    ).rejects.toThrow();
    expect(await store.find(sha(fa.state), "notion")).toEqual({ orgId: a.t.org, host: null });
    expect(await accounts(b.t)).toEqual([]);
    // Shopify: A's state with B's shop is refused before the exchange.
    scopes = { status: 200, body: { access_scopes: [{ handle: "read_orders" }] } };
    const sa = await begun(a, "shopify");
    fetched = [];
    expect(await callback("shopify", query("shopify", sa.state, b.shop), sa.cookie)).toBe(
      "/connectors?error=oauth_failed",
    );
    expect(fetched).toEqual([]);
    // Completed in its own browser, A's flow lands in A, never B.
    scopes = { status: 200, body: { type: "bot" } };
    expect(await callback("notion", query("notion", fa.state), fa.cookie)).toBe(
      "/connectors?connected=notion",
    );
    expect((await accounts(a.t)).map((x) => x.provider)).toEqual(["notion"]);
    expect(await accounts(b.t)).toEqual([]);
  });

  it("a second connect of the same provider ends in connector_exists; B can still connect", async () => {
    const [a, b] = await pair();
    const first = await begun(a, "notion");
    const second = await begun(a, "notion");
    expect(await callback("notion", query("notion", first.state), first.cookie)).toBe(
      "/connectors?connected=notion",
    );
    expect(await callback("notion", query("notion", second.state), second.cookie)).toBe(
      "/connectors?error=connector_exists",
    );
    expect((await accounts(a.t)).length).toBe(1);
    expect(await opens(a.t, "notion", null)).toBe(TOKEN);
    // A new start for A is refused at once; B is untouched.
    expect((await start(a.p, "notion")).status).toBe(409);
    const fb = await begun(b, "notion");
    expect(await callback("notion", query("notion", fb.state), fb.cookie)).toBe(
      "/connectors?connected=notion",
    );
  });

  it("start: an org locked or a session ended after the gate is 403 account_locked and opens no flow", async () => {
    const [a, b] = await pair();
    beforeBegin = async (orgId) => {
      await pgx.admin.execute(
        sql`select * from set_account_lock(${orgId}::uuid, 'on', 'ops', 'test')`,
      );
    };
    const r = await start(a.p, "notion");
    expect(r.status).toBe(403);
    expect(((await r.json()) as { code: string }).code).toBe("account_locked");
    expect(r.headers.get("Set-Cookie")).toBeNull();
    expect(await flowsOf(a.t)).toBe(0);
    beforeBegin = async () => {
      await pgx.admin.execute(
        sql`update sessions set revoked_at = clock_timestamp() where id = ${b.p.session}::uuid`,
      );
    };
    const rb = await start(b.p, "notion");
    expect(rb.status).toBe(403);
    expect(await flowsOf(b.t)).toBe(0);
    // The store itself: a session of another org is not allowed either.
    const [c, d] = await pair();
    expect(
      await store.begin({
        orgId: d.t.org,
        userId: c.p.user,
        sessionId: c.p.session,
        provider: "notion",
        stateHash: sha(randomUUID()),
        host: null,
        ttlSeconds: 600,
      }),
    ).toBe("not_allowed");
    expect(await flowsOf(d.t)).toBe(0);
  });

  it("callback: a session ended or an org locked between start and callback stores nothing", async () => {
    const [a, b] = await pair();
    const fa = await begun(a, "notion");
    const fb = await begun(b, "notion");
    await pgx.admin.execute(
      sql`update sessions set revoked_at = clock_timestamp() where id = ${a.p.session}::uuid`,
    );
    await pgx.admin.execute(
      sql`select * from set_account_lock(${b.t.org}::uuid, 'on', 'ops', 'test')`,
    );
    expect(await callback("notion", query("notion", fa.state), fa.cookie)).toBe(
      "/connectors?error=oauth_failed",
    );
    expect(await callback("notion", query("notion", fb.state), fb.cookie)).toBe(
      "/connectors?error=oauth_failed",
    );
    expect(await accounts(a.t)).toEqual([]);
    expect(await accounts(b.t)).toEqual([]);
    // The flows are used up.
    expect(await store.find(sha(fa.state), "notion")).toBeNull();
    expect(await store.find(sha(fb.state), "notion")).toBeNull();
  });
});
