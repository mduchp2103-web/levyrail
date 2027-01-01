// REAL POSTGRES + a local HTTPS server as two WooCommerce stores: a WooCommerce read is marked with
// the account of the store it read (ADR-037 §2). The set-up is the one of
// connector-read-woocommerce.pg.test.ts: A has two stores, B has one store that A also has.
import { randomBytes, randomUUID } from "node:crypto";
import { type ConnectorRead, type ConnectorReadRequest } from "@levyrail/connectors-verified";
import { executionTokens, reportExecutionResult, sealConnectorSecret, withOrg } from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { hex } from "../../../packages/db/test/action-fixtures.js";
import {
  type DelegatedTenant,
  type StartedAction,
  delegatedTenant,
  startDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { connectorReadPort } from "../src/verify/connector-read.js";
import { readAccountOf } from "../src/verify/read-account.js";
import { PROVIDER_HOSTS, providerLookup, startConnectorSite } from "./connector-site.js";

const SHOP = "shop.example.com";
const STORE = "store.example.org";
const API = "/wp-json/wc/v3";
const REFUND_FIELDS = "dp=6&_fields=id,amount,refunded_payment,date_created_gmt";
const CANARY = "CANARY-9d1c";
/** A key in the store's form, of repeated characters: obviously not a real one. */
const fakeKey = (c: string, d: string) => `ck_${c.repeat(40)}:cs_${d.repeat(40)}`;
const KEY = { aShop: fakeKey("a", "b"), aStore: fakeKey("c", "d"), bShop: fakeKey("e", "f") };
const gmt = (d: Date) => d.toISOString().slice(0, 19);

describePg("the account of a WooCommerce read (ADR-037 §2, real Postgres, fake stores)", () => {
  let pgx: FreshPostgres;
  let site: Awaited<ReturnType<typeof startConnectorSite>>;
  let a: DelegatedTenant;
  let b: DelegatedTenant;
  let aShop: string;
  const key = { id: "k1", key: randomBytes(32) };

  /** Every reading of the worker's clock, as the number of requests the store had seen then. */
  let clock: number[] = [];
  let env = "development";
  const deps = () => ({
    db: pgx.worker,
    key,
    devPort: site.port,
    now: () => {
      clock.push(site.seen.length);
      return new Date();
    },
    read: {
      devPrivateHosts: new Set<string>(PROVIDER_HOSTS),
      ca: site.ca,
      lookup: providerLookup,
      env: { LEVYRAIL_ENV: env },
      timeoutMs: 1500,
    },
  });
  /** A live account and its sealed key, as part B's return function will store them. */
  const connect = async (t: DelegatedTenant, host: string, secret: string) => {
    const id = randomUUID();
    const sealed = sealConnectorSecret(
      key,
      { orgId: t.org, accountId: id, provider: "woocommerce", host },
      secret,
    );
    await queryRows(
      pgx.admin,
      sql`insert into connector_accounts (id, org_id, provider, label, host, credential_ref, created_by_user_id)
          values (${id}::uuid, ${t.org}::uuid, 'woocommerce', 'Store', ${host}, ${`connector/${id}`}, ${t.user}::uuid)`,
    );
    await queryRows(
      pgx.admin,
      sql`insert into connector_secrets (account_id, org_id, key_id, nonce, ciphertext, created_at)
          select a.id, a.org_id, ${sealed.keyId}, ${Buffer.from(sealed.nonce)}, ${Buffer.from(sealed.ciphertext)}, a.created_at
            from connector_accounts a where a.id = ${id}::uuid`,
    );
    return id;
  };
  const call = (t: DelegatedTenant, req: ConnectorReadRequest) =>
    (connectorReadPort(deps(), t.org) as (r: ConnectorReadRequest) => Promise<ConnectorRead<unknown>>)(req); // prettier-ignore
  const refundReq = (s: StartedAction, store = SHOP, order = "1001"): ConnectorReadRequest => ({
    provider: "woocommerce",
    operation: "refunds_for_order",
    params: {
      provider: "woocommerce",
      store,
      order: { id: order },
      amount_micros: "10490000",
      currency: "EUR",
    },
    action_id: s.action,
  });
  const report = (s: StartedAction, externalActionId: string) =>
    withOrg(pgx.app, s.org, (tx) =>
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
  /** An action whose token was issued 30 seconds ago, with the agent's report if any. */
  const started = async (t: DelegatedTenant, id: string | null) => {
    const s = await startDelegated(pgx.app, t, t.keys[0]);
    // The token row is guarded against any change; set-up only, as other worker tests move a time.
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update execution_tokens set issued_at = issued_at - interval '30 seconds' where action_id = ${s.action}::uuid`,
      );
    });
    if (id !== null) await report(s, id);
    return s;
  };
  const issuedAt = async (s: StartedAction) =>
    (
      await withOrg(pgx.app, s.org, (tx) =>
        tx
          .select({ at: executionTokens.issuedAt })
          .from(executionTokens)
          .where(eq(executionTokens.actionId, s.action)),
      )
    )[0]?.at as Date;
  /** Ten seconds after the token, as the store stamps it: in the past, after the window. */
  const after = async (s: StartedAction) => gmt(new Date((await issuedAt(s)).getTime() + 10_000));
  const order = (host: string, id = "1001", currency = "EUR") =>
    site.routes.set(`${host} ${API}/orders/${id}?_fields=id,currency`, {
      status: 200,
      json: { id: Number(id), currency, billing: { email: `${CANARY}@x.test` } },
    });
  const refund = (id: number, created: string, over = {}) => ({
    id,
    amount: "10.490000",
    refunded_payment: true,
    date_created_gmt: created,
    reason: CANARY,
    ...over,
  });

  beforeAll(async () => {
    pgx = await freshPostgres();
    site = await startConnectorSite();
    a = await delegatedTenant(pgx, "WooA", 1_000_000n);
    b = await delegatedTenant(pgx, "WooB", 1_000_000n);
    aShop = await connect(a, SHOP, KEY.aShop);
    await connect(a, STORE, KEY.aStore);
    await connect(b, SHOP, KEY.bShop);
  });
  afterAll(async () => {
    await site.close();
    await pgx.close();
  });
  beforeEach(() => {
    site.seen.length = 0;
    site.routes.clear();
    clock = [];
    env = "development";
  });

  const accountOf = async (t: DelegatedTenant, host: string) =>
    (
      await queryRows<{ id: string }>(
        pgx.admin,
        sql`select id from connector_accounts where org_id = ${t.org}::uuid and provider = 'woocommerce' and host = ${host} and revoked_at is null`,
      )
    )[0]?.id;

  it("each read is marked with the account of the store it read: A's two stores apart, B's store its own", async () => {
    for (const [t, host, id] of [
      [a, SHOP, "77"],
      [a, STORE, "78"],
      [b, SHOP, "79"],
    ] as const) {
      site.seen.length = 0;
      const s = await started(t, id);
      order(host);
      site.routes.set(`${host} ${API}/orders/1001/refunds/${id}?${REFUND_FIELDS}`, {
        status: 200,
        json: refund(Number(id), await after(s)),
      });
      const r = await call(t, refundReq(s, host));
      expect(r).toMatchObject({ result: "ok", objects: [{ id }] });
      const mine = await accountOf(t, host);
      expect(mine).toMatch(/^[0-9a-f-]{36}$/);
      expect(readAccountOf(r)).toBe(mine);
    }
    expect(await accountOf(a, SHOP)).toBe(aShop);
    expect(
      new Set([await accountOf(a, SHOP), await accountOf(a, STORE), await accountOf(b, SHOP)]).size,
    ).toBe(3);
  });

  it("a store the org has no account for is not marked", async () => {
    const s = await started(b, "80");
    const r = await call(b, refundReq(s, STORE));
    expect(r.result).toBe("unavailable");
    expect(readAccountOf(r)).toBeNull();
  });
});
