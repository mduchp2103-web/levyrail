// REAL POSTGRES, F1 §5b (docs/debut/f1-connectors-spec.md; docs/api-spec-v1.md §6.6a): the three
// connector account routes under role levyrail_app. Two tenants (A, B), each with its own site,
// agent, user, session and keys. The provider is a fake `get` that records every request, so each
// case can say how many requests were made, to which host, and that none was made at all.
import { randomBytes, randomUUID } from "node:crypto";
import {
  ConnectorAccount,
  ConnectorAccountList,
  RevokedConnectorAccount,
} from "@levyrail/contracts/api";
import type { KeyCheckAnswer } from "@levyrail/connectors-verified";
import {
  type ApiKeyScope,
  type ConnectorKey,
  connectConnectorAccount,
  connectorSecretFor,
  createApiKey,
  openConnectorSecret,
  revokeConnectorAccount,
  sealConnectorSecret,
  uuidv7,
  withOrg,
} from "@levyrail/db";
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
import { PEPPER, call } from "./actions-harness.js";
import { awaitSafeWindow } from "./auth/window-guard.js";

const SECRET = "s".repeat(40);
const KEY: ConnectorKey = { id: "k1", key: randomBytes(32) };
const PATH = "/v1/connectors/accounts";
const STRIPE = { provider: "stripe", label: "Main", secret: "rk_live_SECRETsecret123", read_only_confirmed: true }; // prettier-ignore
const SHOPIFY = { provider: "shopify", label: "Shop", host: "acme.myshopify.com", secret: "shpat_SECRETsecret456", read_only_confirmed: true }; // prettier-ignore
const NOTION = { provider: "notion", label: "Wiki", secret: "ntn_SECRETsecret789", read_only_confirmed: true }; // prettier-ignore
const OK: KeyCheckAnswer = { status: 200, body: { type: "bot", access_scopes: [{ handle: "read_orders" }] } }; // prettier-ignore

interface Person {
  cookie: string;
  csrf: string;
  user: string;
}

describePg("connector account routes (F1 §5b, real Postgres)", () => {
  let pgx: FreshPostgres;
  let n = 0;
  let asked: { host: string; path: string; headers: Record<string, string> }[] = [];
  let answer: KeyCheckAnswer | Error = OK;
  let logged: unknown[] = [];
  const make = (key: ConnectorKey | null) =>
    createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      logger: { error: (...a: unknown[]) => void logged.push(a) },
      connectors: {
        key,
        get: (host, path, headers) => {
          asked.push({ host, path, headers });
          return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
        },
      },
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
    asked = [];
    answer = OK;
    logged = [];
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
    };
  };
  const pair = async () => {
    const k = String(++n);
    const a = await delegatedTenant(pgx, `CaA${k}`, 1_000_000n);
    const b = await delegatedTenant(pgx, `CaB${k}`, 1_000_000n);
    return { a, b, pa: await signIn(a), pb: await signIn(b) };
  };
  const send = (p: Person, method: string, path: string, body?: unknown, raw?: string, on = app) =>
    on.request(path, {
      method,
      headers: {
        Cookie: p.cookie,
        "X-CSRF-Token": p.csrf,
        ...(body === undefined && raw === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(raw !== undefined
        ? { body: raw }
        : body === undefined
          ? {}
          : { body: JSON.stringify(body) }),
    });
  const problemOf = async (r: Response) => {
    const text = await r.text();
    return { status: r.status, code: (JSON.parse(text) as { code?: string }).code, text };
  };
  const created = async (p: Person, body: unknown) => {
    const r = await send(p, "POST", PATH, body);
    expect(r.status).toBe(201);
    return ConnectorAccount.parse(await r.json());
  };
  const list = async (p: Person) => {
    const r = await send(p, "GET", PATH);
    expect(r.status).toBe(200);
    return ConnectorAccountList.parse(await r.json());
  };
  const stored = (t: DelegatedTenant) =>
    queryRows<{ accounts: string; secrets: string }>(
      pgx.admin,
      sql`select (select count(*) from connector_accounts where org_id = ${t.org}::uuid)::text as accounts,
                 (select count(*) from connector_secrets where org_id = ${t.org}::uuid)::text as secrets`,
    ).then((r) => r[0]);
  const key = async (t: DelegatedTenant, scopes: ApiKeyScope[], agent: boolean) =>
    (
      await createApiKey(pgx.admin, t.org, scopes, {
        pepper: PEPPER,
        ...(agent ? { agentId: t.agent } : { userId: t.user }),
      })
    ).key;

  it("a key is refused on all three routes: an agent key by kind, a human key as not a session", async () => {
    const { a, pa } = await pair();
    const account = await created(pa, STRIPE);
    asked = [];
    const agent = await key(a, ["actions:write", "actions:read"], true);
    const human = await key(a, ["actions:read", "policies:write", "kill_switch:write"], false);
    const routes: [string, string, unknown?][] = [
      ["GET", PATH],
      ["POST", PATH, NOTION],
      ["DELETE", `${PATH}/${account.id}`],
    ];
    for (const [method, path, body] of routes) {
      const byAgent = await problemOf(await call(app, method, path, agent, body));
      expect([byAgent.status, byAgent.code]).toEqual([403, "wrong_principal_kind"]);
      const byHuman = await problemOf(await call(app, method, path, human, body));
      expect([byHuman.status, byHuman.code]).toEqual([403, "session_required"]);
      const unknown = await call(app, method, path, "lr_test_nope_nope", body);
      expect(unknown.status).toBe(401);
      expect((await app.request(path, { method })).status).toBe(401);
      // Every call needs the CSRF header, the list too.
      const noCsrf = await problemOf(
        await app.request(path, { method, headers: { Cookie: pa.cookie } }),
      );
      expect([noCsrf.status, noCsrf.code]).toEqual([403, "csrf_failed"]);
      // A cookie and a key together are two credentials.
      const both = await app.request(path, {
        method,
        headers: { Cookie: pa.cookie, "X-CSRF-Token": pa.csrf, Authorization: `Bearer ${human}` },
      });
      expect(both.status).toBe(400);
    }
    expect(asked).toEqual([]);
    expect(await stored(a)).toEqual({ accounts: "1", secrets: "1" });
    expect((await list(pa)).data.map((x) => x.revoked_at)).toEqual([null]);
  });

  it("connects each provider with one GET to its own host, and stores only a sealed secret", async () => {
    const { a, b, pa, pb } = await pair();
    const s = await created(pa, STRIPE);
    const h = await created(pa, SHOPIFY);
    const o = await created(pa, NOTION);
    expect(asked.map((x) => [x.host, x.path])).toEqual([
      ["api.stripe.com", "/v1/refunds?limit=1"],
      ["acme.myshopify.com", "/admin/oauth/access_scopes.json"],
      ["api.notion.com", "/v1/users/me"],
    ]);
    expect([s, h, o].map((x) => [x.provider, x.label, x.host, x.revoked_at])).toEqual([
      ["stripe", "Main", null, null],
      ["shopify", "Shop", "acme.myshopify.com", null],
      ["notion", "Wiki", null, null],
    ]);
    // Newest first; B sees nothing of A and connects the same provider and shop for itself.
    expect((await list(pa)).data.map((x) => x.id)).toEqual([o.id, h.id, s.id]);
    expect(await list(pb)).toEqual({ data: [], more: false });
    const sb = await created(pb, SHOPIFY);
    expect((await list(pb)).data.map((x) => x.id)).toEqual([sb.id]);
    expect(await stored(b)).toEqual({ accounts: "1", secrets: "1" });

    // The secret is in no row as text; the account's user is the session's; the worker can open it.
    const dump = await queryRows<{ t: string }>(
      pgx.admin,
      sql`select coalesce(string_agg(row_to_json(x)::text || encode(c.ciphertext, 'escape'), ' '), '') as t
            from connector_accounts x join connector_secrets c on c.account_id = x.id
           where x.org_id in (${a.org}::uuid, ${b.org}::uuid)`,
    );
    for (const body of [STRIPE, SHOPIFY, NOTION]) expect(dump[0]?.t).not.toContain(body.secret);
    const by = await queryRows<{ u: string }>(
      pgx.admin,
      sql`select distinct created_by_user_id::text as u from connector_accounts where org_id = ${a.org}::uuid`,
    );
    expect(by).toEqual([{ u: pa.user }]);
    const sealed = await withOrg(pgx.worker, a.org, (tx) => connectorSecretFor(tx, "shopify"));
    expect(sealed).not.toBeNull();
    if (sealed === null) return;
    expect(
      openConnectorSecret(
        KEY,
        { orgId: a.org, accountId: h.id, provider: "shopify", host: "acme.myshopify.com" },
        sealed.sealed,
      ),
    ).toBe(SHOPIFY.secret);
  });

  it("stores the Shopify read scopes the check saw, per tenant; no scopes for another provider (F1 §5c)", async () => {
    const { a, b, pa, pb } = await pair();
    const scopes = (...handles: string[]): KeyCheckAnswer => ({
      status: 200,
      body: { access_scopes: handles.map((handle) => ({ handle })) },
    });
    answer = scopes("read_products", "read_orders");
    const ha = await created(pa, SHOPIFY);
    answer = scopes("read_content");
    const hb = await created(pb, SHOPIFY);
    answer = OK;
    const sa = await created(pa, STRIPE);
    const rows = await queryRows<{ id: string; s: string[] | null }>(
      pgx.admin,
      sql`select id::text as id, read_scopes as s from connector_accounts
           where org_id in (${a.org}::uuid, ${b.org}::uuid)`,
    );
    expect(new Map(rows.map((r) => [r.id, r.s]))).toEqual(
      new Map<string, string[] | null>([
        [ha.id, ["read_orders", "read_products"]],
        [hb.id, ["read_content"]],
        [sa.id, null],
      ]),
    );
    // What the worker port reads for each tenant is its own account's scopes.
    for (const [t, want] of [
      [a, ["read_orders", "read_products"]],
      [b, ["read_content"]],
    ] as const) {
      const got = await withOrg(pgx.worker, t.org, (tx) => connectorSecretFor(tx, "shopify"));
      expect(got?.readScopes).toEqual(want);
    }
  });

  it.each([
    ["a secret key", { ...STRIPE, secret: "sk_live_SECRETx" }, OK, 422, "credential_can_write", 0],
    ["no confirmation", { ...NOTION, read_only_confirmed: false }, OK, 422, "credential_can_write", 0], // prettier-ignore
    ["a write scope", SHOPIFY, { status: 200, body: { access_scopes: [{ handle: "read_orders" }, { handle: "write_orders" }] } }, 422, "credential_can_write", 1], // prettier-ignore
    ["401", STRIPE, { status: 401, body: null }, 422, "credential_refused", 1],
    ["403", NOTION, { status: 403, body: null }, 422, "credential_refused", 1],
    ["no read_orders", SHOPIFY, { status: 200, body: { access_scopes: [] } }, 422, "credential_refused", 1], // prettier-ignore
    ["429", STRIPE, { status: 429, body: null }, 503, "provider_unavailable", 1],
    ["500", SHOPIFY, { status: 500, body: null }, 503, "provider_unavailable", 1],
    ["a time-out", NOTION, "unavailable", 503, "provider_unavailable", 1],
    ["a reader that throws", STRIPE, new Error("Bearer rk_live_SECRETsecret123"), 503, "provider_unavailable", 1], // prettier-ignore
  ] as const)(
    "refuses and stores nothing: %s",
    async (_name, body, given, status, code, requests) => {
      const { a, pa } = await pair();
      answer = given;
      const r = await problemOf(await send(pa, "POST", PATH, body));
      expect([r.status, r.code]).toEqual([status, code]);
      expect(r.text).not.toContain("SECRET");
      expect(asked).toHaveLength(requests);
      expect(await stored(a)).toEqual({ accounts: "0", secrets: "0" });
      expect(JSON.stringify(logged)).not.toContain("SECRET");
      expect(await list(pa)).toEqual({ data: [], more: false });
    },
  );

  it.each([
    ["CR/LF in the secret", { ...STRIPE, secret: "rk_live_a\r\nX-Evil: 1" }],
    ["a space in the secret", { ...STRIPE, secret: "rk_live_a b" }],
    ["4097 bytes", { ...STRIPE, secret: `rk_${"a".repeat(4094)}` }],
    ["an empty secret", { ...STRIPE, secret: "" }],
    ["an unknown field", { ...STRIPE, org_id: randomUUID() }],
    ["a provider of later", { ...STRIPE, provider: "slack" }],
    ["a host that is not a shop", { ...SHOPIFY, host: "acme.myshopify.com.evil.example" }],
    ["an upper-case shop", { ...SHOPIFY, host: "Acme.myshopify.com" }],
    ["Shopify without a host", { ...SHOPIFY, host: undefined }],
    ["a host for Stripe", { ...STRIPE, host: "acme.myshopify.com" }],
    ["no confirmation field", { ...STRIPE, read_only_confirmed: undefined }],
    ["a control character in the label", { ...STRIPE, label: "a\u0007b" }],
  ])("a body of the wrong shape is 400 and makes no request: %s", async (_name, body) => {
    const { a, pa } = await pair();
    const r = await problemOf(await send(pa, "POST", PATH, body));
    expect([r.status, r.code]).toEqual([400, "validation_failed"]);
    expect(r.text).not.toContain("rk_live_a");
    expect(asked).toEqual([]);
    expect(await stored(a)).toEqual({ accounts: "0", secrets: "0" });
  });

  it("a body over 8 KiB or not JSON is 400 before anything else", async () => {
    const { pa } = await pair();
    const big = JSON.stringify({ ...STRIPE, label: "x".repeat(9000) });
    for (const raw of [big, "{not json", "[]"]) {
      const r = await problemOf(await send(pa, "POST", PATH, undefined, raw));
      expect([r.status, r.code]).toEqual([400, "validation_failed"]);
    }
    // 4096 bytes of secret still fit under the cap.
    await created(pa, { ...STRIPE, secret: `rk_${"a".repeat(4093)}` });
  });

  it("a Content-Length that is not a number does not lift the cap: the body is still measured", async () => {
    const { a, pa } = await pair();
    const post = (raw: string) =>
      app.request(PATH, {
        method: "POST",
        headers: {
          Cookie: pa.cookie,
          "X-CSRF-Token": pa.csrf,
          "Content-Type": "application/json",
          "Content-Length": "abc",
        },
        body: raw,
      });
    const big = await problemOf(await post(JSON.stringify({ ...STRIPE, label: "x".repeat(9000) })));
    expect([big.status, big.code]).toEqual([400, "validation_failed"]);
    expect(asked).toEqual([]);
    expect(await stored(a)).toEqual({ accounts: "0", secrets: "0" });
    expect((await post(JSON.stringify(STRIPE))).status).toBe(201);
  });

  it("one live account per provider; revoke deletes the ciphertext; then a new one connects", async () => {
    const { a, b, pa, pb } = await pair();
    const first = await created(pa, STRIPE);
    asked = [];
    const again = await problemOf(await send(pa, "POST", PATH, { ...STRIPE, label: "Other" }));
    expect([again.status, again.code]).toEqual([409, "connector_exists"]);
    // The account exists already: the key is not sent to the provider at all.
    expect(asked).toEqual([]);

    // B cannot revoke A's account, and cannot tell it from one that does not exist.
    const other = await problemOf(await send(pb, "DELETE", `${PATH}/${first.id}`));
    const missing = await problemOf(await send(pb, "DELETE", `${PATH}/${randomUUID()}`));
    expect([other.status, other.code]).toEqual([404, "not_found"]);
    expect(other.text).toBe(missing.text);
    expect((await problemOf(await send(pb, "DELETE", `${PATH}/not-a-uuid`))).status).toBe(404);
    expect(await stored(a)).toEqual({ accounts: "1", secrets: "1" });
    expect(await stored(b)).toEqual({ accounts: "0", secrets: "0" });

    const r1 = await send(pa, "DELETE", `${PATH}/${first.id}`);
    expect(r1.status).toBe(200);
    const revoked = RevokedConnectorAccount.parse(await r1.json());
    expect(revoked.id).toBe(first.id);
    expect(revoked.revoked_at).not.toBeNull();
    expect(await stored(a)).toEqual({ accounts: "1", secrets: "0" });
    // Already revoked: the same row again.
    const r2 = await send(pa, "DELETE", `${PATH}/${first.id}`);
    expect(r2.status).toBe(200);
    expect(RevokedConnectorAccount.parse(await r2.json())).toEqual(revoked);

    const second = await created(pa, { ...STRIPE, label: "New" });
    expect((await list(pa)).data.map((x) => [x.id, x.revoked_at === null])).toEqual([
      [second.id, true],
      [first.id, false],
    ]);
    expect(await stored(a)).toEqual({ accounts: "2", secrets: "1" });
  });

  it("ten POSTs per org per hour, refused ones included; the eleventh is 429 with no request", async () => {
    const { a, pa, pb } = await pair();
    answer = { status: 401, body: null };
    await awaitSafeWindow();
    for (let i = 0; i < 9; i++)
      expect((await send(pa, "POST", PATH, STRIPE)).status, String(i)).toBe(422);
    // A body of the wrong shape counts too: the limit is on the route, not on the provider call.
    expect((await send(pa, "POST", PATH, { nope: 1 })).status).toBe(400);
    asked = [];
    answer = OK;
    // Another person of the same org shares the org's limit.
    const colleague = await signIn(a);
    const r = await send(colleague, "POST", PATH, STRIPE);
    const refused = await problemOf(r);
    expect([refused.status, refused.code]).toEqual([429, "rate_limited"]);
    expect(Number(r.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(Number(r.headers.get("Retry-After"))).toBeLessThanOrEqual(3600);
    expect(asked).toEqual([]);
    expect(await stored(a)).toEqual({ accounts: "0", secrets: "0" });
    // The list and B are not limited by A's POSTs.
    expect((await send(pa, "GET", PATH)).status).toBe(200);
    await created(pb, STRIPE);
  });

  it("without a sealing key nothing is asked of a provider and nothing is stored", async () => {
    const { a, pa } = await pair();
    const keyless = make(null);
    const r = await problemOf(await send(pa, "POST", PATH, STRIPE, undefined, keyless));
    expect([r.status, r.code]).toEqual([503, "service_unavailable"]);
    expect(asked).toEqual([]);
    expect(await stored(a)).toEqual({ accounts: "0", secrets: "0" });
    expect((await send(pa, "GET", PATH, undefined, undefined, keyless)).status).toBe(200);
  });

  it("the list shows at most 100 and says when more exist; a query parameter is refused", async () => {
    const { a, pa } = await pair();
    for (let g = 0; g < 101; g++) {
      const id = uuidv7();
      await connectConnectorAccount(pgx.app, a.org, {
        id,
        userId: pa.user,
        provider: "notion",
        label: `old ${String(g)}`,
        host: null,
        sealed: sealConnectorSecret(
          KEY,
          { orgId: a.org, accountId: id, provider: "notion", host: null },
          "ntn_x",
        ),
      });
      await revokeConnectorAccount(pgx.app, a.org, { userId: pa.user, accountId: id });
    }
    const page = await list(pa);
    expect(page.data).toHaveLength(100);
    expect(page.more).toBe(true);
    expect(page.data[0]?.label).toBe("old 100");
    const q = await problemOf(await send(pa, "GET", `${PATH}?org_id=${a.org}`));
    expect([q.status, q.code]).toEqual([400, "validation_failed"]);
  });
  it("an app without sessions has the routes and lets nobody in", async () => {
    const { a, pa } = await pair();
    const bare = createApp({ db: pgx.app, apiKey: { pepper: PEPPER }, connectors: { key: KEY, get: () => Promise.resolve(OK) } }); // prettier-ignore
    expect((await send(pa, "GET", PATH, undefined, undefined, bare)).status).toBe(401);
    expect((await send(pa, "POST", PATH, STRIPE, undefined, bare)).status).toBe(401);
    const agent = await key(a, ["actions:read"], true);
    expect((await problemOf(await call(bare, "GET", PATH, agent))).code).toBe(
      "wrong_principal_kind",
    );
    expect(await stored(a)).toEqual({ accounts: "0", secrets: "0" });
  });
});
