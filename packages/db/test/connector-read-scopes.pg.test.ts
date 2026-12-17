// REAL POSTGRES: migration 0084 (F1 §5c option (a), issue #1043: the Shopify read handles granted
// at connect are stored on the account) under role levyrail_app. Every case makes its own two
// tenants (A, B), each with its own site, agent, user and session.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ConnectorAccountInvalid,
  type ConnectorProvider,
  type Db,
  type ShopifyReadScope,
  connectConnectorAccount,
  connectorAccountFor,
  connectorSecretFor,
  listConnectorAccounts,
  oauthBeginConnect,
  oauthCompleteConnect,
  revokeConnectorAccount,
  withOrg,
} from "../src/index.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = () => hash(randomBytes(16).toString("hex"));

describePg("Shopify read scopes on the connector account (0084, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
  });
  afterAll(async () => {
    await pgx.close();
  });

  const admin = <T>(q: ReturnType<typeof sql>) => queryRows<T>(pgx.admin, q);
  const pair = async (): Promise<[DelegatedTenant, DelegatedTenant]> => {
    const k = String(++n);
    return [
      await delegatedTenant(pgx, `RsA${k}`, 1_000_000n),
      await delegatedTenant(pgx, `RsB${k}`, 1_000_000n),
    ];
  };
  const sealed = (fill: number) => ({
    keyId: "k1",
    nonce: new Uint8Array(12).fill(fill),
    ciphertext: new Uint8Array(40).fill(fill),
  });
  const connect = (
    t: DelegatedTenant,
    provider: ConnectorProvider,
    readScopes?: readonly string[] | null,
  ) =>
    connectConnectorAccount(app, t.org, {
      id: crypto.randomUUID(),
      userId: t.user,
      provider,
      label: "Main",
      host: provider === "shopify" ? `shop-${t.org.slice(0, 8)}.myshopify.com` : null,
      sealed: sealed(7),
      ...(readScopes === undefined ? {} : { readScopes: readScopes as ShopifyReadScope[] | null }),
    });
  const live = (t: DelegatedTenant, provider: ConnectorProvider) =>
    withOrg(app, t.org, (tx) => connectorAccountFor(tx, t.org, provider));
  const secret = (t: DelegatedTenant, provider: ConnectorProvider) =>
    withOrg(app, t.org, (tx) => connectorSecretFor(tx, provider));
  const count = async () =>
    Number((await admin<{ n: string }>(sql`select count(*)::text as n from connector_accounts`))[0]?.n); // prettier-ignore

  it("the granted handles are stored distinct and sorted, and each tenant reads only its own", async () => {
    const [a, b] = await pair();
    const acc = await connect(a, "shopify", ["read_products", "read_orders", "read_products"]);
    expect(acc.readScopes).toEqual(["read_orders", "read_products"]);
    await connect(b, "shopify", ["read_content"]);
    expect((await live(a, "shopify"))?.readScopes).toEqual(["read_orders", "read_products"]);
    expect((await live(b, "shopify"))?.readScopes).toEqual(["read_content"]);
    expect((await secret(a, "shopify"))?.readScopes).toEqual(["read_orders", "read_products"]);
    expect((await secret(b, "shopify"))?.readScopes).toEqual(["read_content"]);
    const listed = await withOrg(app, a.org, (tx) => listConnectorAccounts(tx, a.org));
    expect(listed.map((x) => x.readScopes)).toEqual([["read_orders", "read_products"]]);
    // B never sees A's handles, not even by naming A's org.
    expect(await withOrg(app, b.org, (tx) => listConnectorAccounts(tx, a.org))).toEqual([]);

    // All three; and the secret is the one stored with the account.
    await revokeConnectorAccount(app, a.org, { userId: a.user, accountId: acc.id });
    const all = await connect(a, "shopify", ["read_content", "read_products", "read_orders"]);
    expect(all.readScopes).toEqual(["read_content", "read_orders", "read_products"]);
    expect((await secret(a, "shopify"))?.accountId).toBe(all.id);
  });

  it("omitted, null and empty store no scope: never an implied grant", async () => {
    const [a, b] = await pair();
    expect((await connect(a, "shopify")).readScopes).toBeNull();
    expect((await secret(a, "shopify"))?.readScopes).toBeNull();
    expect((await connect(b, "shopify", [])).readScopes).toEqual([]);
    expect((await secret(b, "shopify"))?.readScopes).toEqual([]);
    const [c] = await pair();
    expect((await connect(c, "shopify", null)).readScopes).toBeNull();
    // Another provider has none, and its secret read says so.
    expect((await connect(c, "stripe")).readScopes).toBeNull();
    expect((await secret(c, "stripe"))?.readScopes).toBeNull();
  });

  it("no other handle can be stored, write_* included, and no handle at all for another provider", async () => {
    const [a, b] = await pair();
    const before = await count();
    const refused = async (t: DelegatedTenant, provider: ConnectorProvider, scopes: string[]) => {
      await expect(connect(t, provider, scopes)).rejects.toBeInstanceOf(ConnectorAccountInvalid);
    };
    await refused(a, "shopify", ["write_orders"]);
    await refused(a, "shopify", ["read_orders", "write_products"]);
    await refused(a, "shopify", ["read_customers"]);
    await refused(a, "shopify", ["read_orders", "read_all_orders"]);
    await refused(a, "shopify", ["READ_ORDERS"]);
    await refused(a, "shopify", ["read_orders "]);
    await refused(a, "shopify", [""]);
    await refused(a, "shopify", ['read_orders","write_orders']);
    await refused(b, "stripe", ["read_orders"]);
    await refused(b, "notion", []);
    await refused(b, "webflow", ["read_content"]);
    expect(await count()).toBe(before);
    expect(await live(a, "shopify")).toBeNull();
    // The table refuses it too, whoever writes: a NULL element, a fourth element.
    const direct = (scopes: string) =>
      admin(
        sql`insert into connector_accounts (id, org_id, provider, label, host, credential_ref, created_by_user_id, read_scopes)
            select x.id, ${a.org}::uuid, 'shopify', 'Main', 'direct.myshopify.com', 'connector/' || x.id::text, ${a.user}::uuid, ${scopes}::text[]
              from (select gen_random_uuid() as id) x`,
      );
    await expectDbError(direct("{read_orders,NULL}"), /connector_accounts_read_scopes/);
    await expectDbError(direct("{read_orders,read_orders,read_orders,read_orders}"), /connector_accounts_read_scopes/); // prettier-ignore
    await expectDbError(direct("{write_orders}"), /connector_accounts_read_scopes/);
  });

  it("the 0059 signature of connect_connector_account still connects, with no handle stored", async () => {
    const [a, b] = await pair();
    const old = (t: DelegatedTenant, provider: string, host: string | null) =>
      withOrg(app, t.org, (tx) =>
        queryRows<{ id: string; read_scopes: string[] | null; org_id: string }>(
          tx,
          sql`select id, read_scopes, org_id from connect_connector_account(gen_random_uuid(), ${t.user}::uuid,
                ${provider}, 'Old', ${host}, 'k1', decode(repeat('07', 12), 'hex'), decode(repeat('07', 40), 'hex'))`,
        ),
      );
    expect(await old(a, "shopify", "old-a.myshopify.com")).toMatchObject([{ read_scopes: null, org_id: a.org }]); // prettier-ignore
    expect(await old(b, "stripe", null)).toMatchObject([{ read_scopes: null, org_id: b.org }]);
    expect((await secret(a, "shopify"))?.readScopes).toBeNull();
    // The rules are the same function's: a second one is refused, and B's user is no user of A.
    await expectDbError(old(a, "shopify", "old-a.myshopify.com"), /already connected/);
    await expectDbError(
      withOrg(app, a.org, (tx) =>
        tx.execute(
          sql`select connect_connector_account(gen_random_uuid(), ${b.user}::uuid, 'notion', 'Old', null,
                'k1', decode(repeat('07', 12), 'hex'), decode(repeat('07', 40), 'hex'))`,
        ),
      ),
      /not a user of the organization/,
    );
  });

  it("the handles never change after connect, also at revoke", async () => {
    const [a, b] = await pair();
    const acc = await connect(a, "shopify", ["read_orders"]);
    const other = await connect(b, "shopify", ["read_content"]);
    await expectDbError(
      admin(sql`update connector_accounts set read_scopes = '{read_orders,read_products}' where id = ${acc.id}::uuid`), // prettier-ignore
      /the only change is the revoke/,
    );
    await expectDbError(
      admin(sql`update connector_accounts set read_scopes = null where id = ${acc.id}::uuid`),
      /the only change is the revoke/,
    );
    const revoked = await revokeConnectorAccount(app, a.org, { userId: a.user, accountId: acc.id });
    expect(revoked.readScopes).toEqual(["read_orders"]);
    expect(await secret(a, "shopify")).toBeNull();
    expect((await secret(b, "shopify"))?.accountId).toBe(other.id);
  });

  it("an OAuth connect stores the granted handles the same way, and a refused list leaves the flow good", async () => {
    const [a, b] = await pair();
    const signIn = async (t: DelegatedTenant) => {
      const [u] = await admin<{ id: string; person: string }>(
        sql`with p as (insert into people (id, email) values (gen_random_uuid(), ${`${fresh().slice(0, 12)}@example.com`}) returning id)
            insert into users (id, org_id, display_name, person_id)
            select gen_random_uuid(), ${t.org}::uuid, 'owner', p.id from p
            returning id, person_id as person`,
      );
      if (u === undefined) throw new Error("no user");
      const [s] = await admin<{ id: string }>(
        sql`insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
            select gen_random_uuid(), ${t.org}::uuid, ${u.id}::uuid, ${u.person}::uuid, ${fresh()}, ${fresh()},
                   x.at, x.at + interval '1 hour' from (select clock_timestamp() as at) x
            returning id`,
      );
      if (s === undefined) throw new Error("no session");
      return { userId: u.id, sessionId: s.id };
    };
    const flow = async (t: DelegatedTenant, provider: "shopify" | "notion") => {
      const stateHash = fresh();
      const host = provider === "shopify" ? `shop-${t.org.slice(0, 8)}.myshopify.com` : null;
      const began = await oauthBeginConnect(app, t.org, {
        ...(await signIn(t)),
        provider,
        stateHash,
        host,
        ttlSeconds: 600,
      });
      expect(began).toBe("begun");
      return { stateHash, provider, orgId: t.org, host, label: "Main", sealed: sealed(5) };
    };
    const fa = await flow(a, "shopify");
    // A write handle, then a handle for a provider that has none: an error, the flow not used up.
    await expectDbError(
      oauthCompleteConnect(app, { ...fa, accountId: crypto.randomUUID(), readScopes: ["read_orders", "write_orders" as ShopifyReadScope] }), // prettier-ignore
      /connector_accounts_read_scopes/,
    );
    expect(await live(a, "shopify")).toBeNull();
    expect(
      await oauthCompleteConnect(app, { ...fa, accountId: crypto.randomUUID(), readScopes: ["read_products", "read_content", "read_content"] }), // prettier-ignore
    ).toBe("connected");
    expect((await live(a, "shopify"))?.readScopes).toEqual(["read_content", "read_products"]);
    expect((await secret(a, "shopify"))?.readScopes).toEqual(["read_content", "read_products"]);

    const fn = await flow(b, "notion");
    await expectDbError(
      oauthCompleteConnect(app, { ...fn, accountId: crypto.randomUUID(), readScopes: ["read_orders"] }), // prettier-ignore
      /connector_accounts_read_scopes/,
    );
    expect(await oauthCompleteConnect(app, { ...fn, accountId: crypto.randomUUID() })).toBe("connected"); // prettier-ignore
    expect((await live(b, "notion"))?.readScopes).toBeNull();
    // Omitted for Shopify: no scope.
    const fb = await flow(b, "shopify");
    expect(await oauthCompleteConnect(app, { ...fb, accountId: crypto.randomUUID() })).toBe("connected"); // prettier-ignore
    expect((await live(b, "shopify"))?.readScopes).toBeNull();
  });

  it("the migration's backfill: accounts stored before it get read_orders and nothing more; other providers get none", async () => {
    const [a, b] = await pair();
    // Accounts as they were before 0084: no handles stored.
    const sa = await connect(a, "shopify");
    const na = await connect(a, "notion");
    const sb = await connect(b, "shopify");
    await revokeConnectorAccount(app, b.org, { userId: b.user, accountId: sb.id });
    const file = readFileSync(
      new URL("../drizzle/0084_connector_read_scopes.sql", import.meta.url),
      "utf8",
    );
    const statements = file.split("--> statement-breakpoint").map((s) => s.trim());
    const at = statements.findIndex((s) => /DISABLE TRIGGER connector_accounts_guard;$/.test(s));
    expect(at).toBeGreaterThan(0);
    const three = statements.slice(at, at + 3);
    expect(three[1]).toMatch(/^UPDATE "connector_accounts" SET read_scopes = /);
    expect(three[2]).toMatch(/^ALTER TABLE "connector_accounts" ENABLE TRIGGER connector_accounts_guard;$/); // prettier-ignore
    for (const s of three) await pgx.admin.execute(sql.raw(s));

    const scopes = async (id: string) =>
      (await admin<{ s: string[] | null }>(sql`select read_scopes as s from connector_accounts where id = ${id}::uuid`))[0]?.s; // prettier-ignore
    expect(await scopes(sa.id)).toEqual(["read_orders"]);
    expect(await scopes(sb.id)).toEqual(["read_orders"]);
    expect(await scopes(na.id)).toBeNull();
    expect((await secret(a, "shopify"))?.readScopes).toEqual(["read_orders"]);
    // The guard is back on.
    await expectDbError(
      admin(sql`update connector_accounts set label = 'x' where id = ${sa.id}::uuid`),
      /the only change is the revoke/,
    );
  });

  it("privileges: the tenant role executes the connect functions and the secret read; the helper is nobody's", async () => {
    const granted = await admin<{ f: string; r: string }>(
      sql`select p.oid::regprocedure::text as f, r.rolname as r from pg_proc p
            join pg_roles r on has_function_privilege(r.oid, p.oid, 'execute')
           where p.proname in ('connect_connector_account', 'oauth_complete_connect', 'connector_secret_for', 'connector_read_scopes')
             and r.rolname like 'levyrail%' order by 1, 2`,
    );
    expect(granted).toEqual([
      { f: "connect_connector_account(uuid,uuid,text,text,text,text,bytea,bytea)", r: "levyrail_app" }, // prettier-ignore
      { f: "connect_connector_account(uuid,uuid,text,text,text,text,bytea,bytea)", r: "levyrail_worker" }, // prettier-ignore
      { f: "connect_connector_account(uuid,uuid,text,text,text,text,bytea,bytea,text[],text,text[])", r: "levyrail_app" }, // prettier-ignore
      { f: "connect_connector_account(uuid,uuid,text,text,text,text,bytea,bytea,text[],text,text[])", r: "levyrail_worker" }, // prettier-ignore
      { f: "connector_secret_for(text)", r: "levyrail_app" },
      { f: "connector_secret_for(text)", r: "levyrail_worker" },
      // 0085 (ADR-011b §2.5) added the read by site.
      { f: "connector_secret_for(text,text)", r: "levyrail_app" },
      { f: "connector_secret_for(text,text)", r: "levyrail_worker" },
      { f: "oauth_complete_connect(text,text,uuid,uuid,text,text,text,bytea,bytea,text[])", r: "levyrail_app" }, // prettier-ignore
      { f: "oauth_complete_connect(text,text,uuid,uuid,text,text,text,bytea,bytea,text[])", r: "levyrail_worker" }, // prettier-ignore
    ]);
  });
});
