// REAL POSTGRES + a local HTTPS server as the providers: the `connector_read` port for a verify-only
// read (ADR-032 §3.4). The request names a verification, not an action: its `since` stands in for
// the token time, its `object_id` for the reported id, and its account is the only one the read
// may use. Two tenants, A and B, each with its own Stripe account.
import { randomBytes } from "node:crypto";
import type { ConnectorRead, ConnectorReadRequest } from "@levyrail/connectors-verified";
import {
  type ConnectorProvider,
  connectConnectorAccount,
  revokeConnectorAccount,
  sealConnectorSecret,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type DelegatedTenant,
  delegatedTenant,
  startDelegated,
} from "../../../packages/db/test/delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { connectorReadPort } from "../src/verify/connector-read.js";
import { PROVIDER_HOSTS, providerLookup, startConnectorSite } from "./connector-site.js";

const SINCE = "2027-01-15T07:00:00.000Z";
const LIST = "api.stripe.com /v1/refunds?payment_intent=pi_1&limit=100";
const EMPTY = { status: 200, json: { object: "list", has_more: false, data: [] } };

describePg("connector_read port for a verification (real Postgres, fake providers)", () => {
  let pgx: FreshPostgres;
  let site: Awaited<ReturnType<typeof startConnectorSite>>;
  let a: DelegatedTenant;
  let b: DelegatedTenant;
  const account: Record<"a" | "b", string> = { a: "", b: "" };
  const key = { id: "k1", key: randomBytes(32) };
  const SECRET = { a: "rk_test_SECRET_OF_A", b: "rk_test_SECRET_OF_B" };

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
  const connect = async (t: DelegatedTenant, provider: ConnectorProvider, secret: string) => {
    const id = crypto.randomUUID();
    await connectConnectorAccount(pgx.app, t.org, {
      id,
      userId: t.user,
      provider,
      label: "Main",
      host: null,
      sealed: sealConnectorSecret(
        key,
        { orgId: t.org, accountId: id, provider, host: null },
        secret,
      ),
    });
    return id;
  };
  const call = (t: DelegatedTenant, req: unknown): Promise<ConnectorRead<unknown>> =>
    (connectorReadPort(deps(), t.org) as (r: ConnectorReadRequest) => Promise<ConnectorRead<unknown>>)(req as ConnectorReadRequest); // prettier-ignore
  /** A person's verification of `t`, still reading. */
  const verification = async (
    t: DelegatedTenant,
    over: { provider?: string; accountId?: string | null; objectId?: string | null } = {},
  ) => {
    const id = crypto.randomUUID();
    const provider = over.provider ?? "stripe";
    const accountId = over.accountId === undefined ? account[t === a ? "a" : "b"] : over.accountId;
    // Set-up only: the row the API's function would write, past its guard trigger.
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`
      insert into verifications (id, org_id, created_by_user_id, type, provider, account_id,
        object_id, since, tier, wait, idempotency_key, request_sha256, expected_sha256, state,
        created_at)
      values (${id}::uuid, ${t.org}::uuid, ${t.user}::uuid, ${`${provider}.refund_payment`},
        ${provider}, ${accountId}::uuid, ${over.objectId ?? null}, ${SINCE}::timestamptz, 'lite',
        'async', ${`k-${id}`}, ${"a".repeat(64)}, ${"b".repeat(64)}, 'reading', now())`);
    });
    return id;
  };
  const stripeReq = (subject: Record<string, string>) => ({
    provider: "stripe",
    operation: "refunds_for_payment",
    params: {
      provider: "stripe",
      payment: { kind: "payment_intent", id: "pi_1" },
      amount_minor: "500",
      currency: "USD",
    },
    ...subject,
  });

  beforeAll(async () => {
    pgx = await freshPostgres();
    site = await startConnectorSite();
    a = await delegatedTenant(pgx, "VrA", 1_000_000n);
    b = await delegatedTenant(pgx, "VrB", 1_000_000n);
    account.a = await connect(a, "stripe", SECRET.a);
    account.b = await connect(b, "stripe", SECRET.b);
  });
  afterAll(async () => {
    await site.close();
    await pgx.close();
  });
  beforeEach(() => {
    site.seen.length = 0;
    site.routes.clear();
  });

  it("each tenant's verification is read with its own key; since and object_id are the context", async () => {
    for (const [t, secret] of [
      [a, SECRET.a],
      [b, SECRET.b],
    ] as const) {
      site.seen.length = 0;
      site.routes.set(LIST, EMPTY);
      const v = await verification(t);
      expect(await call(t, stripeReq({ verification_id: v }))).toEqual({
        result: "ok",
        context: { token_issued_at: SINCE, reported_object_id: null },
        truncated: false,
        objects: [],
      });
      expect(site.seen.map((x) => x.headers.authorization)).toEqual([`Bearer ${secret}`]);
    }
  });

  it("the verification's object_id is the reported id, read by id as an agent's report is", async () => {
    site.routes.set(LIST, EMPTY);
    site.routes.set("api.stripe.com /v1/refunds/re_7", {
      status: 200,
      json: {
        id: "re_7",
        object: "refund",
        amount: 500,
        currency: "usd",
        status: "succeeded",
        created: 1_800_000_000,
        payment_intent: "pi_1",
        charge: null,
      },
    });
    const v = await verification(a, { objectId: "re_7" });
    const r = await call(a, stripeReq({ verification_id: v }));
    expect(r).toMatchObject({
      result: "ok",
      context: { token_issued_at: SINCE, reported_object_id: "re_7" },
      objects: [{ id: "re_7" }],
    });
    expect(site.seen.map((x) => x.path)).toEqual([
      "/v1/refunds?payment_intent=pi_1&limit=100",
      "/v1/refunds/re_7",
    ]);
  });

  it("another tenant's verification, another provider's, or an unknown id: read_failed, nothing sent", async () => {
    const va = await verification(a);
    const vb = await verification(b);
    const shopify = await verification(a, { provider: "shopify" });
    for (const [t, v] of [
      [b, va],
      [a, vb],
      [a, shopify],
      [a, crypto.randomUUID()],
    ] as const)
      expect(await call(t, stripeReq({ verification_id: v }))).toEqual({
        result: "unavailable",
        code: "read_failed",
      });
    // A request naming no subject, both subjects, or a malformed id is no read either.
    const s = await startDelegated(pgx.app, a, a.keys[0]);
    for (const subject of [
      {},
      { verification_id: va, action_id: s.action },
      { verification_id: "not-a-uuid" },
    ])
      expect(await call(a, stripeReq(subject))).toEqual({
        result: "unavailable",
        code: "read_failed",
      });
    expect(site.seen).toEqual([]);
  });

  it("an action's read in the same port is unchanged: the org's account, the token's time", async () => {
    site.routes.set(LIST, EMPTY);
    const s = await startDelegated(pgx.app, a, a.keys[0]);
    expect(await call(a, stripeReq({ action_id: s.action }))).toMatchObject({
      result: "ok",
      context: { reported_object_id: null },
    });
    expect(site.seen.map((x) => x.headers.authorization)).toEqual([`Bearer ${SECRET.a}`]);
  });

  it("a verification with no account is no_credential, though the org has one; nothing is sent", async () => {
    const v = await verification(a, { accountId: null });
    expect(await call(a, stripeReq({ verification_id: v }))).toEqual({
      result: "unavailable",
      code: "no_credential",
    });
    expect(site.seen).toEqual([]);
  });

  it("after a revoke and reconnect, the read never moves to the new account: account_mismatch", async () => {
    const v = await verification(b);
    await revokeConnectorAccount(pgx.app, b.org, { userId: b.user, accountId: account.b });
    account.b = await connect(b, "stripe", "rk_test_NEW_OF_B");
    expect(await call(b, stripeReq({ verification_id: v }))).toEqual({
      result: "unavailable",
      code: "account_mismatch",
    });
    expect(site.seen).toEqual([]);
    // A new verification of B, on the new account, reads with it.
    site.routes.set(LIST, EMPTY);
    const fresh = await verification(b);
    expect(await call(b, stripeReq({ verification_id: fresh }))).toMatchObject({ result: "ok" });
    expect(site.seen.map((x) => x.headers.authorization)).toEqual(["Bearer rk_test_NEW_OF_B"]);
  });
});
