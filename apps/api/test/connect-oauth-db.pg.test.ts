// REAL POSTGRES, ADR-011 §2.5 (api-spec §6.6b): the connect routes on the real flow functions of
// migrations 0083 and 0084 (`dbConnectFlowStore`) and the real session gate. Two tenants (A, B),
// each with its own site, user, session and Shopify shop (hard rule 16). The providers are fakes
// behind the injected `fetch` and `get`.
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { KeyCheckAnswer } from "@levyrail/connectors-verified";
import {
  type ConnectorKey,
  connectorSecretFor,
  openConnectorSecret,
  revokeConnectorAccount,
  sealConnectorSecret,
  withOrg,
} from "@levyrail/db";
import type { FetchLike } from "@levyrail/oauth-core";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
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
import type { Env } from "../src/auth.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { dbConnectFlowStore } from "../src/db-connect-flow-store.js";
import { type ConnectFlowStore, registerConnectOAuthRoutes } from "../src/routes/connect-oauth.js";
import type { ConnectProvider } from "../src/routes/connect-providers.js";
import { signedInGate } from "../src/routes/signed-in.js";

const SECRET = "s".repeat(40);
const KEY: ConnectorKey = { id: "k1", key: randomBytes(32) };
const ORIGIN = "https://app.levyrail.test";
const CLIENTS = {
  notion: { clientId: "notion-client", clientSecret: "notion-secret-0123456789" },
  shopify: { clientId: "shopify-client", clientSecret: "shopify-secret-0123456789" },
};
const TOKEN = "ntn_GRANTEDtoken0123456789";
const SHOP_TOKEN = "shpat_GRANTEDtoken0123456789";
const NOTION_OK: KeyCheckAnswer = { status: 200, body: { type: "bot" } };
const SHOP_READ: KeyCheckAnswer = {
  status: 200,
  body: { access_scopes: [{ handle: "read_products" }, { handle: "read_orders" }] },
};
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

describePg("connect routes on the real flow store (ADR-011 §2.5, migrations 0083, 0084)", () => {
  let pgx: FreshPostgres;
  let n = 0;
  let fetched: string[] = [];
  let grant: Record<string, unknown> = {};
  let scopes: KeyCheckAnswer = NOTION_OK;
  /** Run inside `begin`, before the real call: the race between the gate and the flow. */
  let beforeBegin: (orgId: string) => Promise<void> = () => Promise.resolve();
  let store: ConnectFlowStore;
  let app: Hono<Env>;

  const fetch: FetchLike = (url, init) => {
    fetched.push(`${init.method} ${url}`);
    return Promise.resolve({ status: 200, text: () => Promise.resolve(JSON.stringify(grant)) });
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    store = dbConnectFlowStore(pgx.app);
    const racing: ConnectFlowStore = {
      ...store,
      begin: async (orgId, f) => {
        await beforeBegin(orgId);
        return store.begin(orgId, f);
      },
    };
    app = new Hono<Env>();
    registerConnectOAuthRoutes(app, {
      providers: CLIENTS,
      flows: racing,
      fetch,
      appOrigin: ORIGIN,
      signedIn: signedInGate({
        db: pgx.app,
        apiKey: { pepper: "p".repeat(32) },
        session: { sessionSecret: SECRET },
      }),
      key: KEY,
      get: () => Promise.resolve(scopes),
    });
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(() => {
    fetched = [];
    grant = { access_token: TOKEN };
    scopes = NOTION_OK;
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
  /** Two orgs, each with its own site, signed-in user and Shopify shop. */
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
  /** Starts a flow; answers its state and the binding cookie of the browser that started it. */
  const begun = async (s: Signed, provider: ConnectProvider) => {
    const r = await start(s.p, provider, provider === "shopify" ? { shop: s.shop } : undefined);
    expect(r.status).toBe(200);
    const { authorize_url } = (await r.json()) as { authorize_url: string };
    const state = new URL(authorize_url).searchParams.get("state") ?? "";
    return { state, cookie: `__Host-levyrail_oauth=${state}` };
  };
  /** The provider's redirect back: Shopify's signed with the app secret over the sorted params. */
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
  const callback = async (provider: ConnectProvider, q: URLSearchParams, cookie?: string) => {
    const r = await app.request(
      `/v1/connectors/oauth/${provider}/callback?${q.toString()}`,
      cookie === undefined ? {} : { headers: { Cookie: cookie } },
    );
    expect(r.status).toBe(303);
    return (r.headers.get("Location") ?? "").replace(ORIGIN, "");
  };
  const accounts = (t: DelegatedTenant) =>
    queryRows<{
      provider: string;
      host: string | null;
      created_by_user_id: string;
      read_scopes: string[] | null;
    }>(
      pgx.admin,
      sql`select provider, host, created_by_user_id, read_scopes from connector_accounts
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
    const s = await withOrg(pgx.worker, t.org, (tx) => connectorSecretFor(tx, provider));
    if (s === null) return null;
    return openConnectorSecret(
      KEY,
      { orgId: t.org, accountId: s.accountId, provider, host },
      s.sealed,
    );
  };

  it("start → callback stores each org's account for its own shop, sealed for that org only; read scopes for Shopify, null for Notion", async () => {
    const [a, b] = await pair();
    const na = await begun(a, "notion");
    expect(await callback("notion", query("notion", na.state), na.cookie)).toBe(
      "/connections?connected=notion",
    );
    grant = { access_token: SHOP_TOKEN };
    scopes = SHOP_READ;
    const sa = await begun(a, "shopify");
    const sb = await begun(b, "shopify");
    expect(await callback("shopify", query("shopify", sb.state, b.shop), sb.cookie)).toBe(
      "/connections?connected=shopify",
    );
    scopes = { status: 200, body: { access_scopes: [{ handle: "read_orders" }] } };
    expect(await callback("shopify", query("shopify", sa.state, a.shop), sa.cookie)).toBe(
      "/connections?connected=shopify",
    );
    expect(fetched).toContain(`POST https://${a.shop}/admin/oauth/access_token`);
    expect(fetched).toContain(`POST https://${b.shop}/admin/oauth/access_token`);
    expect(await accounts(a.t)).toEqual([
      { provider: "notion", host: null, created_by_user_id: a.p.user, read_scopes: null },
      {
        provider: "shopify",
        host: a.shop,
        created_by_user_id: a.p.user,
        read_scopes: ["read_orders"],
      },
    ]);
    expect(await accounts(b.t)).toEqual([
      {
        provider: "shopify",
        host: b.shop,
        created_by_user_id: b.p.user,
        read_scopes: ["read_orders", "read_products"],
      },
    ]);
    expect(await opens(a.t, "notion", null)).toBe(TOKEN);
    expect(await opens(a.t, "shopify", a.shop)).toBe(SHOP_TOKEN);
    expect(await opens(b.t, "shopify", b.shop)).toBe(SHOP_TOKEN);
    expect(await opens(b.t, "notion", null)).toBeNull();
    // A's secret does not open as B's (the seal binds the org).
    const s = await withOrg(pgx.worker, a.t.org, (tx) => connectorSecretFor(tx, "shopify"));
    expect(s).not.toBeNull();
    if (s !== null)
      expect(
        openConnectorSecret(
          KEY,
          { orgId: b.t.org, accountId: s.accountId, provider: "shopify", host: a.shop },
          s.sealed,
        ),
      ).toBeNull();
    // The flows are used up.
    expect(await store.find(sha(na.state), "notion")).toBeNull();
    expect(await store.find(sha(sb.state), "shopify")).toBeNull();
  });

  it("hasLiveAccount reads the org's own live accounts only", async () => {
    const [a, b] = await pair();
    const fa = await begun(a, "notion");
    expect(await callback("notion", query("notion", fa.state), fa.cookie)).toBe(
      "/connections?connected=notion",
    );
    expect(await store.hasLiveAccount(a.t.org, "notion")).toBe(true);
    expect(await store.hasLiveAccount(a.t.org, "shopify")).toBe(false);
    expect(await store.hasLiveAccount(b.t.org, "notion")).toBe(false);
    const s = await withOrg(pgx.worker, a.t.org, (tx) => connectorSecretFor(tx, "notion"));
    await revokeConnectorAccount(pgx.app, a.t.org, {
      userId: a.p.user,
      accountId: s?.accountId ?? "",
    });
    expect(await store.hasLiveAccount(a.t.org, "notion")).toBe(false);
    // Revoked, it can be connected again.
    const again = await begun(a, "notion");
    expect(await callback("notion", query("notion", again.state), again.cookie)).toBe(
      "/connections?connected=notion",
    );
  });

  it("a flow of org A never completes into org B", async () => {
    const [a, b] = await pair();
    const fa = await begun(a, "notion");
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
        readScopes: null,
      }),
    ).rejects.toThrow();
    expect(await store.find(sha(fa.state), "notion")).toEqual({ orgId: a.t.org, host: null });
    expect(await accounts(b.t)).toEqual([]);
    // Shopify: A's flow with B's shop is refused before the exchange, and A's flow stays good.
    scopes = SHOP_READ;
    const sa = await begun(a, "shopify");
    fetched = [];
    expect(await callback("shopify", query("shopify", sa.state, b.shop), sa.cookie)).toBe(
      "/connections?error=oauth_failed",
    );
    expect(fetched).toEqual([]);
    expect(await store.find(sha(sa.state), "shopify")).toEqual({ orgId: a.t.org, host: a.shop });
    // Completed in its own browser, A's flows land in A, never in B.
    grant = { access_token: SHOP_TOKEN };
    expect(await callback("shopify", query("shopify", sa.state, a.shop), sa.cookie)).toBe(
      "/connections?connected=shopify",
    );
    scopes = NOTION_OK;
    grant = { access_token: TOKEN };
    expect(await callback("notion", query("notion", fa.state), fa.cookie)).toBe(
      "/connections?connected=notion",
    );
    expect(await accounts(a.t)).toMatchObject([
      { provider: "notion", host: null },
      { provider: "shopify", host: a.shop },
    ]);
    expect(await accounts(b.t)).toEqual([]);
  });

  it("a state taken to another browser fails before any call and leaves the flow to its owner", async () => {
    const [a, b] = await pair();
    const fa = await begun(a, "notion");
    const fb = await begun(b, "notion");
    // B's browser (B's own binding cookie) with A's state; a browser with no cookie at all.
    expect(await callback("notion", query("notion", fa.state), fb.cookie)).toBe(
      "/connections?error=oauth_failed",
    );
    expect(await callback("notion", query("notion", fa.state))).toBe(
      "/connections?error=oauth_failed",
    );
    // A's cookie with B's state: the same.
    expect(await callback("notion", query("notion", fb.state), fa.cookie)).toBe(
      "/connections?error=oauth_failed",
    );
    expect(fetched).toEqual([]);
    expect(await accounts(a.t)).toEqual([]);
    expect(await accounts(b.t)).toEqual([]);
    expect(await store.find(sha(fa.state), "notion")).toEqual({ orgId: a.t.org, host: null });
    expect(await store.find(sha(fb.state), "notion")).toEqual({ orgId: b.t.org, host: null });
    // A state of one provider does not find a flow of the other.
    expect(await store.find(sha(fa.state), "shopify")).toBeNull();
  });

  it("a replayed callback does nothing: no exchange, no second account, the secret unchanged", async () => {
    const [a, b] = await pair();
    const fa = await begun(a, "notion");
    const q = query("notion", fa.state);
    expect(await callback("notion", q, fa.cookie)).toBe("/connections?connected=notion");
    const before = await queryRows<{ id: string; ciphertext: Uint8Array }>(
      pgx.admin,
      sql`select a.id, s.ciphertext from connector_accounts a
          join connector_secrets s on s.account_id = a.id where a.org_id = ${a.t.org}::uuid`,
    );
    expect(before.length).toBe(1);
    fetched = [];
    grant = { access_token: "ntn_REPLAYEDtoken0123456789" };
    expect(await callback("notion", q, fa.cookie)).toBe("/connections?error=oauth_failed");
    expect(fetched).toEqual([]);
    const after = await queryRows<{ id: string; ciphertext: Uint8Array }>(
      pgx.admin,
      sql`select a.id, s.ciphertext from connector_accounts a
          join connector_secrets s on s.account_id = a.id where a.org_id = ${a.t.org}::uuid`,
    );
    expect(after).toEqual(before);
    expect(await opens(a.t, "notion", null)).toBe(TOKEN);
    expect(await accounts(b.t)).toEqual([]);
  });

  it("a second connect of the same provider ends in connector_exists; B can still connect", async () => {
    const [a, b] = await pair();
    const first = await begun(a, "notion");
    const second = await begun(a, "notion");
    expect(await callback("notion", query("notion", first.state), first.cookie)).toBe(
      "/connections?connected=notion",
    );
    grant = { access_token: "ntn_SECONDtoken0123456789" };
    expect(await callback("notion", query("notion", second.state), second.cookie)).toBe(
      "/connections?error=connector_exists",
    );
    expect((await accounts(a.t)).length).toBe(1);
    expect(await opens(a.t, "notion", null)).toBe(TOKEN);
    // The losing flow is used up.
    expect(await store.find(sha(second.state), "notion")).toBeNull();
    // A new start for A is refused at once; B is untouched.
    const again = await start(a.p, "notion");
    expect(again.status).toBe(409);
    expect(((await again.json()) as { code: string }).code).toBe("connector_exists");
    const fb = await begun(b, "notion");
    expect(await callback("notion", query("notion", fb.state), fb.cookie)).toBe(
      "/connections?connected=notion",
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
      await store.begin(d.t.org, {
        userId: c.p.user,
        sessionId: c.p.session,
        provider: "notion",
        stateHash: sha(randomUUID()),
        host: null,
        ttlSeconds: 600,
      }),
    ).toBe("not_allowed");
    expect(await flowsOf(d.t)).toBe(0);
    expect(await flowsOf(c.t)).toBe(0);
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
      "/connections?error=oauth_failed",
    );
    expect(await callback("notion", query("notion", fb.state), fb.cookie)).toBe(
      "/connections?error=oauth_failed",
    );
    expect(await accounts(a.t)).toEqual([]);
    expect(await accounts(b.t)).toEqual([]);
    // The flows are used up.
    expect(await store.find(sha(fa.state), "notion")).toBeNull();
    expect(await store.find(sha(fb.state), "notion")).toBeNull();
  });
});
