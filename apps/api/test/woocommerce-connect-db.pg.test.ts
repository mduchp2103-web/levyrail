// REAL POSTGRES, docs/connectors/woocommerce.md §5 and §9 (cases 12 to 14): the connect routes on the
// real flow functions of migration 0143 (`dbWoocommerceConnectStore`) and the real session gate, against
// two local HTTPS stores. Two tenants (A, B), each with its own site, signed-in owner and session.
import { randomUUID } from "node:crypto";
import { openConnectorSecret } from "@levyrail/db";
import { sha256Hex } from "@levyrail/oauth-core";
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
import { dbWoocommerceConnectStore } from "../src/db-woocommerce-connect-store.js";
import { signedInGate } from "../src/routes/signed-in.js";
import { accountLabel } from "../src/woocommerce-connect/flow.js";
import { woocommerceLimits } from "../src/woocommerce-connect/limits.js";
import { registerWoocommerceConnectRoutes } from "../src/woocommerce-connect/routes.js";
import { APP, SEALING } from "./woo-fake-store.js";
import { HOST_A, HOST_B, KEY, PROBE, Stores, makeCert } from "./woo-store-harness.js";
import { awaitSafeWindow } from "./auth/window-guard.js";

const SECRET = "s".repeat(40);
const BINDING = "__Host-levyrail_oauth";

interface Person {
  cookie: string;
  csrf: string;
  user: string;
  session: string;
}
interface Signed {
  t: DelegatedTenant;
  p: Person;
}

describePg("WooCommerce connect routes on the real flow store (0143)", () => {
  let pgx: FreshPostgres;
  let stores: Stores;
  let app: Hono<Env>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    const made = makeCert();
    stores = new Stores(made.cert, made.key);
    await stores.start();
    app = new Hono<Env>();
    registerWoocommerceConnectRoutes(app, {
      store: dbWoocommerceConnectStore(pgx.app),
      key: SEALING,
      appOrigin: APP,
      network: stores.network(),
      signedIn: signedInGate({
        db: pgx.app,
        apiKey: { pepper: "p".repeat(32) },
        session: { sessionSecret: SECRET },
      }),
      limits: { start: () => Promise.resolve(null), callback: async (_c, next) => next() },
    });
  });
  afterAll(async () => {
    stores.stop();
    await pgx.close();
  });
  beforeEach(() => {
    stores.reset();
    stores.of(HOST_A).readOnly();
    stores.of(HOST_B).readOnly();
  });

  const signIn = async (t: DelegatedTenant, role: string): Promise<Person> => {
    const [user, personId, id] = [randomUUID(), randomUUID(), randomUUID()];
    const { secret, secretHash } = newSessionSecret();
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${personId}::uuid, ${`p-${id.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id, role)
          values (${user}::uuid, ${t.org}::uuid, 'ann', ${personId}::uuid, ${role})`,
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
      const t = await delegatedTenant(pgx, `WcDb${side}${k}`, 1_000_000n);
      return { t, p: await signIn(t, "owner") };
    };
    return [await one("A"), await one("B")];
  };
  const start = (p: Person, store: string) =>
    app.request("/v1/connectors/woocommerce/start", {
      method: "POST",
      headers: { Cookie: p.cookie, "X-CSRF-Token": p.csrf, "content-type": "application/json" },
      body: JSON.stringify({ store }),
    });
  const begun = async (p: Person, host: string) => {
    const r = await start(p, host);
    expect(r.status).toBe(200);
    const { authorize_url } = (await r.json()) as { authorize_url: string };
    return new URL(authorize_url).searchParams.get("user_id") ?? "";
  };
  const callback = (state: string) =>
    app.request("/v1/connectors/woocommerce/callback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        key_id: 3,
        user_id: state,
        consumer_key: KEY.consumerKey,
        consumer_secret: KEY.consumerSecret,
        key_permissions: "read",
      }),
    });
  const back = async (state: string, cookie = state) => {
    const r = await app.request(`/v1/connectors/woocommerce/return?success=1&user_id=${state}`, {
      headers: { Cookie: `${BINDING}=${cookie}` },
    });
    expect(r.status).toBe(303);
    return (r.headers.get("location") ?? "").replace(APP, "");
  };
  const accounts = (t: DelegatedTenant) =>
    queryRows<{ id: string; host: string; created_by_user_id: string }>(
      pgx.admin,
      sql`select id, host, created_by_user_id from connector_accounts
          where org_id = ${t.org}::uuid and provider = 'woocommerce' and revoked_at is null`,
    );
  const pending = (t: DelegatedTenant) =>
    queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from connector_pending_secrets where org_id = ${t.org}::uuid`,
    ).then((r) => r[0]?.n ?? -1);
  const flows = (t: DelegatedTenant) =>
    queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from oauth_flows
          where org_id = ${t.org}::uuid and purpose = 'woocommerce_connect'`,
    ).then((r) => r[0]?.n ?? -1);

  it("connects a store for the session's org, seals the key for that account, and keeps the other org out", async () => {
    const [a, b] = await pair();
    const state = await begun(a.p, HOST_A);
    // Org B has its own flow for the same store, waiting for its callback; A's connect leaves it alone.
    const stateB = await begun(b.p, HOST_A);
    expect(await flows(a.t)).toBe(1);
    expect(await flows(b.t)).toBe(1);

    expect((await callback(state)).status).toBe(200);
    expect(await pending(a.t)).toBe(1);
    expect(await pending(b.t)).toBe(0);

    expect(await back(state)).toBe("/connections?connected=woocommerce");
    expect(await pending(a.t)).toBe(0);
    expect(await flows(a.t)).toBe(0);
    const [acct] = await accounts(a.t);
    expect(acct).toEqual(expect.objectContaining({ host: HOST_A, created_by_user_id: a.p.user }));
    expect(await accounts(b.t)).toEqual([]);
    expect(await flows(b.t)).toBe(1);
    expect(await pending(b.t)).toBe(0);

    const [row] = await queryRows<{ key_id: string; nonce: Uint8Array; ciphertext: Uint8Array }>(
      pgx.admin,
      sql`select key_id, nonce, ciphertext from connector_secrets where account_id = ${acct?.id ?? ""}::uuid`,
    );
    const opened = openConnectorSecret(
      SEALING,
      { orgId: a.t.org, accountId: acct?.id ?? "", provider: "woocommerce", host: HOST_A },
      {
        keyId: row?.key_id ?? "",
        nonce: row?.nonce ?? new Uint8Array(),
        ciphertext: row?.ciphertext ?? new Uint8Array(),
      },
    );
    expect(opened).toBe(`${KEY.consumerKey}:${KEY.consumerSecret}`);
    // The same store, connected again by the same org: refused; B's flow for it still finishes.
    expect((await start(a.p, HOST_A)).status).toBe(409);
    expect((await callback(stateB)).status).toBe(200);
    expect(await back(stateB)).toBe("/connections?connected=woocommerce");
    expect(await accounts(b.t)).toEqual([expect.objectContaining({ host: HOST_A })]);
    expect(await accounts(a.t)).toHaveLength(1);
  });

  it("the binding cookie of another org's flow, at the return, burns the flow named by the state and stores nothing", async () => {
    const [a, b] = await pair();
    const sa = await begun(a.p, HOST_A);
    const sb = await begun(b.p, HOST_B);
    expect((await callback(sa)).status).toBe(200);
    expect(await back(sa, sb)).toBe("/connections?error=oauth_failed");
    expect(await pending(a.t)).toBe(0);
    expect(await flows(a.t)).toBe(0);
    expect(await accounts(a.t)).toEqual([]);
    // Org B's own flow is untouched and still finishes.
    expect(await flows(b.t)).toBe(1);
    expect((await callback(sb)).status).toBe(200);
    expect(await back(sb)).toBe("/connections?connected=woocommerce");
    expect(await accounts(b.t)).toEqual([expect.objectContaining({ host: HOST_B })]);
  });

  it("a state works once; an unknown state, a repeated callback and an early return store nothing", async () => {
    const [a] = await pair();
    const state = await begun(a.p, HOST_A);
    // Return before the callback: nothing pending, the flow is burnt.
    expect(await back(state)).toBe("/connections?error=oauth_failed");
    expect((await callback(state)).status).toBe(400);
    expect(await flows(a.t)).toBe(0);

    const s2 = await begun(a.p, HOST_A);
    expect((await callback(s2)).status).toBe(200);
    expect((await callback(s2)).status).toBe(400);
    expect(await pending(a.t)).toBe(1);
    expect((await callback("f".repeat(43))).status).toBe(400);
    expect(await back(s2)).toBe("/connections?connected=woocommerce");
    expect(await back(s2)).toBe("/connections?error=oauth_failed");
    expect(await accounts(a.t)).toHaveLength(1);
  });

  it("an expired flow gives nothing live at the return; the sweep removes its sealed key (spec §9 case 14)", async () => {
    const [a, b] = await pair();
    const state = await begun(a.p, HOST_A);
    const other = await begun(b.p, HOST_B);
    expect((await callback(state)).status).toBe(200);
    expect((await callback(other)).status).toBe(200);
    expect(await pending(a.t)).toBe(1);
    // The person comes back after the flow's ten minutes: the flow and its key are old.
    await pgx.admin.execute(
      sql`update oauth_flows set created_at = created_at - interval '20 minutes',
            expires_at = expires_at - interval '20 minutes'
          where org_id = ${a.t.org}::uuid and purpose = 'woocommerce_connect'`,
    );
    await pgx.admin.execute(
      sql`update connector_pending_secrets set created_at = created_at - interval '20 minutes'
          where org_id = ${a.t.org}::uuid`,
    );
    expect(await back(state)).toBe("/connections?error=oauth_failed");
    expect(await accounts(a.t)).toEqual([]);
    // Nothing the route can do deletes the key at once (find hides an expired flow): the sweep does.
    await pgx.admin.execute(sql`select woocommerce_purge_pending()`);
    expect(await pending(a.t)).toBe(0);
    expect(await flows(a.t)).toBe(0);
    // The other org's live flow is untouched by the sweep and finishes.
    expect(await pending(b.t)).toBe(1);
    expect(await back(other)).toBe("/connections?connected=woocommerce");
  });

  it("the adapter refuses another org's context for a flow: nothing of the flow's org changes", async () => {
    const [a, b] = await pair();
    const adapter = dbWoocommerceConnectStore(pgx.app);
    const state = await begun(a.p, HOST_A);
    const stateHash = sha256Hex(state);
    const sealed = {
      keyId: "k1",
      nonce: new Uint8Array(12).fill(1),
      ciphertext: new Uint8Array(40).fill(2),
    };
    // The key is sealed for B's org and the flow is A's: the function rolls the statement back.
    await expect(adapter.storePending(b.t.org, { stateHash, sealed })).rejects.toThrow();
    expect(await pending(a.t)).toBe(0);
    expect(await adapter.find(stateHash)).toEqual({
      orgId: a.t.org,
      host: HOST_A,
      stage: "callback",
    });
    // Stored properly for A, then B's context cannot take it or complete it.
    expect(await adapter.storePending(a.t.org, { stateHash, sealed })).toBe("stored");
    await expect(adapter.takePending(b.t.org, stateHash)).rejects.toThrow();
    expect(await pending(a.t)).toBe(1);
    const took = await adapter.takePending(a.t.org, stateHash);
    expect(took).toEqual(expect.objectContaining({ outcome: "take", host: HOST_A }));
    await expect(
      adapter.complete(b.t.org, { stateHash, accountId: randomUUID(), label: HOST_A, sealed }),
    ).rejects.toThrow();
    expect(await accounts(a.t)).toEqual([]);
    expect(await accounts(b.t)).toEqual([]);
    expect(await adapter.abort(stateHash)).toBe(true);
    expect(await flows(a.t)).toBe(0);
  });

  it("a store host of 194 characters connects: the database takes the cut label and keeps the whole host", async () => {
    const [a] = await pair();
    const adapter = dbWoocommerceConnectStore(pgx.app);
    const long = `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.example.com`;
    const stateHash = sha256Hex("long-host-state");
    const sealed = {
      keyId: "k1",
      nonce: new Uint8Array(12).fill(1),
      ciphertext: new Uint8Array(40).fill(2),
    };
    expect(
      await adapter.begin(a.t.org, {
        userId: a.p.user,
        sessionId: a.p.session,
        stateHash,
        host: long,
        ttlSeconds: 600,
      }),
    ).toBe("begun");
    expect(await adapter.storePending(a.t.org, { stateHash, sealed })).toBe("stored");
    expect((await adapter.takePending(a.t.org, stateHash)).outcome).toBe("take");
    expect(
      await adapter.complete(a.t.org, {
        stateHash,
        accountId: randomUUID(),
        label: accountLabel(long),
        sealed,
      }),
    ).toBe("connected");
    const [row] = await queryRows<{ host: string; label: string }>(
      pgx.admin,
      sql`select host, label from connector_accounts where org_id = ${a.t.org}::uuid and provider = 'woocommerce'`,
    );
    expect(row?.host).toBe(long);
    expect(row?.label).toHaveLength(80);
  });

  it("a key the store accepts for writing connects nothing and leaves no key behind", async () => {
    const [a] = await pair();
    stores.of(HOST_A).replies.set(PROBE, { status: 404, body: "{}" });
    const state = await begun(a.p, HOST_A);
    expect((await callback(state)).status).toBe(200);
    expect(await back(state)).toBe("/connections?error=key_can_write");
    expect(await pending(a.t)).toBe(0);
    expect(await flows(a.t)).toBe(0);
    expect(await accounts(a.t)).toEqual([]);
  });

  it("a member who is not an owner or admin cannot start, and no flow is stored", async () => {
    const [a] = await pair();
    const viewer = await signIn(a.t, "viewer");
    const r = await start(viewer, HOST_A);
    expect(r.status).toBe(403);
    expect(await flows(a.t)).toBe(0);
    expect(stores.of(HOST_A).seen).toEqual([]);
  });

  it("limits starts per person and callbacks per address, each in its own bucket, on the real counters", async () => {
    const [a, b] = await pair();
    let ip = "203.0.113.7";
    const limited = new Hono<Env>();
    registerWoocommerceConnectRoutes(limited, {
      store: dbWoocommerceConnectStore(pgx.app),
      key: SEALING,
      appOrigin: APP,
      network: stores.network(),
      signedIn: signedInGate({
        db: pgx.app,
        apiKey: { pepper: "p".repeat(32) },
        session: { sessionSecret: SECRET },
      }),
      limits: woocommerceLimits(
        pgx.app,
        { ipHashKey: "h".repeat(40), socketAddress: () => ip },
        { startPerHour: 2, callbackPerMinute: 2 },
      ),
    });
    const startAs = (p: Person) =>
      limited.request("/v1/connectors/woocommerce/start", {
        method: "POST",
        headers: { Cookie: p.cookie, "X-CSRF-Token": p.csrf, "content-type": "application/json" },
        body: JSON.stringify({ store: HOST_A }),
      });
    await awaitSafeWindow();
    expect((await startAs(a.p)).status).toBe(200);
    expect((await startAs(a.p)).status).toBe(200);
    const refused = await startAs(a.p);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).not.toBeNull();
    // The other person has their own budget.
    expect((await startAs(b.p)).status).toBe(200);

    const post = () =>
      limited.request("/v1/connectors/woocommerce/callback", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
    await awaitSafeWindow();
    expect((await post()).status).toBe(400);
    expect((await post()).status).toBe(400);
    expect((await post()).status).toBe(429);
    // Another address has its own budget.
    ip = "198.51.100.9";
    expect((await post()).status).toBe(400);
  });
});
