// REAL POSTGRES: migration 0142 (issue #1669 part A; ADR-011c §2 items 1 and 3; F1 §5), the
// WooCommerce account: one per store host, no uniqueness of a store across orgs, the host's shape,
// the host selecting the account and its secret, and no key from the generic connect function.
// Every case makes its own two tenants (A, B) with two stores each. Accounts are stored as the
// part B return function will store them (that function is not in this migration).
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  connectConnectorAccount,
  connectorAccountFor,
  connectorSecretFor,
  revokeConnectorAccount,
  withOrg,
} from "../src/index.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const STORE_1 = "shop.example.com";
const STORE_2 = "store.example.org";

describePg("the WooCommerce account, one per store (0142, real Postgres)", () => {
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
      await delegatedTenant(pgx, `WooA${k}`, 1_000_000n),
      await delegatedTenant(pgx, `WooB${k}`, 1_000_000n),
    ];
  };
  /** Stores a live woocommerce account and its sealed secret, as part B's return will. */
  const store = async (t: DelegatedTenant, host: string, fill = 7): Promise<string> => {
    const id = randomUUID();
    await admin(
      sql`insert into connector_accounts (id, org_id, provider, label, host, credential_ref, created_by_user_id)
          values (${id}::uuid, ${t.org}::uuid, 'woocommerce', 'Store', ${host}, ${`connector/${id}`}, ${t.user}::uuid)`,
    );
    await admin(
      sql`insert into connector_secrets (account_id, org_id, key_id, nonce, ciphertext, created_at)
          select a.id, a.org_id, 'k1', ${Buffer.alloc(12, fill)}, ${Buffer.alloc(40, fill)}, a.created_at
            from connector_accounts a where a.id = ${id}::uuid`,
    );
    return id;
  };
  const account = (t: DelegatedTenant, host: string | null) =>
    withOrg(app, t.org, (tx) => connectorAccountFor(tx, t.org, "woocommerce", host));
  const secret = (t: DelegatedTenant, host: string | null) =>
    withOrg(pgx.worker, t.org, (tx) => connectorSecretFor(tx, "woocommerce", host));

  it("an org holds one account per store and many stores; the same store in two orgs is two accounts", async () => {
    const [a, b] = await pair();
    const a1 = await store(a, STORE_1, 1);
    const a2 = await store(a, STORE_2, 2);
    const b1 = await store(b, STORE_1, 3);
    const b2 = await store(b, STORE_2, 4);
    expect((await account(a, STORE_1))?.id).toBe(a1);
    expect((await account(a, STORE_2))?.id).toBe(a2);
    expect((await account(b, STORE_1))?.id).toBe(b1);
    expect((await account(b, STORE_2))?.id).toBe(b2);
    // A second live account for one store in one org is refused; in the other org it was stored.
    await expectDbError(
      store(a, STORE_1),
      /duplicate key value violates unique constraint "connector_accounts_live_site_unique"/,
    );
    await expectDbError(
      store(b, STORE_2),
      /duplicate key value violates unique constraint "connector_accounts_live_site_unique"/,
    );
  });

  it("the host selects the account and its secret, under the org's own scope; no host finds none", async () => {
    const [a, b] = await pair();
    const a1 = await store(a, STORE_1, 1);
    const a2 = await store(a, STORE_2, 2);
    const b1 = await store(b, STORE_1, 3);
    expect(await account(a, null)).toBeNull();
    expect(await secret(a, null)).toBeNull();
    // The older one-argument read never returns a store's key either (it would pick any store).
    expect(
      await withOrg(pgx.worker, a.org, (tx) =>
        queryRows(tx, sql`select 1 from connector_secret_for('woocommerce')`),
      ),
    ).toEqual([]);
    expect(await secret(a, STORE_1)).toMatchObject({ accountId: a1, orgId: a.org, host: STORE_1 });
    expect(Buffer.from((await secret(a, STORE_1))?.sealed.ciphertext ?? [])).toEqual(
      Buffer.alloc(40, 1),
    );
    expect(await secret(a, STORE_2)).toMatchObject({ accountId: a2, orgId: a.org, host: STORE_2 });
    // B asks for the same store: it gets its own key, never A's.
    expect(await secret(b, STORE_1)).toMatchObject({ accountId: b1, orgId: b.org });
    expect(Buffer.from((await secret(b, STORE_1))?.sealed.ciphertext ?? [])).toEqual(
      Buffer.alloc(40, 3),
    );
    // B asks for A's other store: B has none.
    expect(await secret(b, STORE_2)).toBeNull();
    expect(await account(b, STORE_2)).toBeNull();
    // An unknown store, or another spelling of A's, finds nothing.
    expect(await secret(a, "SHOP.example.com")).toBeNull();
    expect(await secret(a, "other.example.com")).toBeNull();
  });

  it("a revoked store's account and key are gone for the read, and the store can be connected again", async () => {
    const [a, b] = await pair();
    const a1 = await store(a, STORE_1, 1);
    const b1 = await store(b, STORE_1, 3);
    await revokeConnectorAccount(app, a.org, { userId: a.user, accountId: a1 });
    expect(await account(a, STORE_1)).toBeNull();
    expect(await secret(a, STORE_1)).toBeNull();
    // B's account for the same store is untouched.
    expect(await secret(b, STORE_1)).toMatchObject({ accountId: b1 });
    const again = await store(a, STORE_1, 5);
    expect((await secret(a, STORE_1))?.accountId).toBe(again);
  });

  it("the host's shape: lower case, two labels or more, no port, scheme, path or space, at most 200 bytes", async () => {
    const [a, b] = await pair();
    const label = "a".repeat(63);
    const long200 = `${[label, label, label].join(".")}.${"b".repeat(8)}`; // 63*3 + 3 + 8 = 200
    for (const [t, host] of [
      [a, "xn--bcher-kva.example"],
      [b, "shop-1.example.co.uk"],
      [a, long200],
    ] as const)
      await store(t, host);
    for (const [t, host] of [
      [a, "localhost"],
      [b, "Shop.example.com"],
      [a, "shop.example.com:8443"],
      [b, "https://shop.example.com"],
      [a, "shop.example.com/wp"],
      [b, "shop .example.com"],
      [a, "-shop.example.com"],
      [b, "shop-.example.com"],
      [a, "shop..example.com"],
      [b, ".example.com"],
      [a, "example.com."],
      [b, `${long200}c`],
      [a, `${"a".repeat(64)}.example.com`],
      [b, "[::1].example"],
      // An IPv4 literal in any form the URL parser accepts: a number as the last label.
      [a, "127.0.0.1"],
      [b, "169.254.169.254"],
      [a, "10.0.0.1"],
      [b, "127.1"],
      [a, "0x7f.0.0.1"],
      [b, "shop.example.123"],
      [a, "shop.example.0x1f"],
      [a, ""],
    ] as const)
      await expectDbError(store(t, host), /connector_accounts_host/);
    // No host at all is refused for woocommerce.
    await expectDbError(
      admin(
        sql`insert into connector_accounts (id, org_id, provider, label, host, credential_ref, created_by_user_id)
            select x.id, ${a.org}::uuid, 'woocommerce', 'x', null, 'connector/' || x.id::text, ${a.user}::uuid
              from (select gen_random_uuid() as id) x`,
      ),
      /connector_accounts_host/,
    );
  });

  it("the generic connect function refuses a woocommerce key, in both orgs; other providers are unchanged", async () => {
    const [a, b] = await pair();
    for (const t of [a, b]) {
      const id = randomUUID();
      await expectDbError(
        connectConnectorAccount(app, t.org, {
          id,
          userId: t.user,
          provider: "woocommerce",
          label: "Main",
          host: STORE_1,
          sealed: { keyId: "k1", nonce: new Uint8Array(12), ciphertext: new Uint8Array(40) },
        }),
        /a value is refused/,
      );
      // Shopify keeps its one account per org.
      const shop = `${t === a ? "a" : "b"}-shop${String(n)}.myshopify.com`;
      const shopify = (id2: string) =>
        connectConnectorAccount(app, t.org, {
          id: id2,
          userId: t.user,
          provider: "shopify",
          label: "Main",
          host: shop,
          readScopes: ["read_orders"],
          sealed: { keyId: "k1", nonce: new Uint8Array(12), ciphertext: new Uint8Array(40) },
        });
      await shopify(randomUUID());
      await expectDbError(shopify(randomUUID()), /already connected/);
    }
    const none = await admin<{ n: number }>(
      sql`select count(*)::int as n from connector_accounts where provider = 'woocommerce' and org_id in (${a.org}::uuid, ${b.org}::uuid)`,
    );
    expect(none[0]?.n).toBe(0);
  });

  it("an erased store's placeholder host passes the real host check, once per account; evidence keys accept the provider", async () => {
    const [a, b] = await pair();
    const id = await store(a, STORE_1);
    const [r] = await admin<{ host: string }>(
      sql`select connector_erased_host('woocommerce', ${id}::uuid, ${STORE_1}) as host`,
    );
    expect(r?.host).toBe(`erased-${id}.invalid`);
    // The placeholder is stored through the CHECK itself (not a copy of its pattern), in A and in
    // B: each account's placeholder is its own, so two erased stores never collide.
    for (const t of [a, b]) {
      const [p] = await admin<{ host: string }>(
        sql`select connector_erased_host('woocommerce', gen_random_uuid(), ${STORE_1}) as host`,
      );
      await store(t, p?.host ?? "");
    }
    const [c] = await admin<{ def: string }>(
      sql`select pg_get_constraintdef(oid) as def from pg_constraint
           where conname = 'connector_evidence_keys_provider_known'`,
    );
    expect(c?.def).toContain("'woocommerce'::text");
  });
});
