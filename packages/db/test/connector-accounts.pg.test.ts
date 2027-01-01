// REAL POSTGRES: migration 0059 (F1 connectors; docs/debut/f1-connectors-spec.md §4a.3, §5, §5a;
// issue #789) under role levyrail_app. Every case makes its own two tenants (A, B), each with
// its own site, agent, user, budget and agent keys.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ConnectorAccountExists,
  ConnectorAccountInvalid,
  type ConnectorProvider,
  type Db,
  connectConnectorAccount,
  connectorAccountFor,
  connectorSecretFor,
  listConnectorAccounts,
  revokeConnectorAccount,
  settleConnectorObjects,
  verificationResults,
  withOrg,
} from "../src/index.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

describePg("connector accounts and the evidence key (0059, real Postgres)", () => {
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

  const pair = async (): Promise<[DelegatedTenant, DelegatedTenant]> => {
    const k = String(++n);
    return [
      await delegatedTenant(pgx, `CoA${k}`, 1_000_000n),
      await delegatedTenant(pgx, `CoB${k}`, 1_000_000n),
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
    over: {
      userId?: string;
      host?: string | null;
      label?: string;
      fill?: number;
      org?: string;
    } = {},
  ) =>
    connectConnectorAccount(app, over.org ?? t.org, {
      id: crypto.randomUUID(),
      userId: over.userId ?? t.user,
      provider,
      label: over.label ?? "Main",
      host: over.host ?? null,
      sealed: sealed(over.fill ?? 7),
    });
  const live = (t: DelegatedTenant, provider: ConnectorProvider) =>
    withOrg(app, t.org, (tx) => connectorAccountFor(tx, t.org, provider));
  const secret = (t: DelegatedTenant, provider: ConnectorProvider) =>
    withOrg(pgx.worker, t.org, (tx) => connectorSecretFor(tx, provider));
  const secretRows = async () =>
    (
      await queryRows<{ account_id: string }>(
        pgx.admin,
        sql`select account_id from connector_secrets`,
      )
    ).map((r) => r.account_id);

  it("an account is connected by a user of exactly its org, one per provider, and read by that org only", async () => {
    const [a, b] = await pair();
    const acc = await connect(a, "stripe");
    expect(acc).toMatchObject({
      orgId: a.org,
      provider: "stripe",
      label: "Main",
      host: null,
      credentialRef: `connector/${acc.id}`,
      createdByUserId: a.user,
      revokedAt: null,
    });
    expect((await live(a, "stripe"))?.id).toBe(acc.id);
    expect(await live(a, "notion")).toBeNull();
    // B sees nothing of A's: not the account, not through A's org id, not the secret.
    expect(await live(b, "stripe")).toBeNull();
    expect(await withOrg(app, b.org, (tx) => connectorAccountFor(tx, a.org, "stripe"))).toBeNull();
    expect(await withOrg(app, b.org, (tx) => listConnectorAccounts(tx, a.org))).toEqual([]);
    expect(await secret(b, "stripe")).toBeNull();

    // B's user is no user of A; no user at all (an agent key) cannot connect either.
    await expect(connect(a, "notion", { userId: b.user })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(connect(a, "notion", { userId: crypto.randomUUID() })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(connect(a, "stripe")).rejects.toBeInstanceOf(ConnectorAccountExists);
    // B connects the same provider on its own.
    const other = await connect(b, "stripe", { fill: 9 });
    expect((await live(b, "stripe"))?.id).toBe(other.id);
    expect((await secret(a, "stripe"))?.sealed.nonce[0]).toBe(7);
    expect((await secret(b, "stripe"))?.sealed.nonce[0]).toBe(9);
  });

  it("the host is the Shopify shop and nothing else; a label is one short line", async () => {
    const [a] = await pair();
    await expect(connect(a, "shopify")).rejects.toBeInstanceOf(ConnectorAccountInvalid);
    for (const host of ["evil.example.com", "Shop.myshopify.com", "a.myshopify.com.evil.io", ""])
      await expect(connect(a, "shopify", { host })).rejects.toBeInstanceOf(ConnectorAccountInvalid);
    await expect(connect(a, "stripe", { host: "acme.myshopify.com" })).rejects.toBeInstanceOf(
      ConnectorAccountInvalid,
    );
    for (const label of ["", "   ", "a\nb", "x".repeat(81)])
      await expect(connect(a, "stripe", { label })).rejects.toBeInstanceOf(ConnectorAccountInvalid);
    expect(await withOrg(app, a.org, (tx) => listConnectorAccounts(tx, a.org))).toEqual([]);
    const shop = await connect(a, "shopify", { host: "acme.myshopify.com" });
    expect((await secret(a, "shopify"))?.host).toBe("acme.myshopify.com");
    expect(shop.host).toBe("acme.myshopify.com");
  });

  it("the sealed secret is read through the function only and is deleted at revoke", async () => {
    const [a, b] = await pair();
    const acc = await connect(a, "stripe");
    const s = await secret(a, "stripe");
    expect(s).toMatchObject({ accountId: acc.id, orgId: a.org, provider: "stripe", host: null });
    expect(s?.sealed.keyId).toBe("k1");
    expect(Buffer.from(s?.sealed.ciphertext ?? []).equals(Buffer.alloc(40, 7))).toBe(true);
    await expectDbError(
      withOrg(app, a.org, (tx) => tx.execute(sql`select * from connector_secrets`)),
      /permission denied/,
    );

    // B cannot revoke A's account; a stranger and B's user cannot revoke it inside A.
    await expect(
      revokeConnectorAccount(app, b.org, { userId: b.user, accountId: acc.id }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      revokeConnectorAccount(app, a.org, { userId: b.user, accountId: acc.id }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(await secretRows()).toContain(acc.id);

    const gone = await revokeConnectorAccount(app, a.org, { userId: a.user, accountId: acc.id });
    expect(gone.revokedAt).not.toBeNull();
    expect(await secretRows()).not.toContain(acc.id);
    expect(await secret(a, "stripe")).toBeNull();
    expect(await live(a, "stripe")).toBeNull();
    // Again changes nothing; a new connection is a new row and the old one stays as history.
    const again = await revokeConnectorAccount(app, a.org, { userId: a.user, accountId: acc.id });
    expect(again.revokedAt).toEqual(gone.revokedAt);
    const next = await connect(a, "stripe", { fill: 3 });
    const all = await withOrg(app, a.org, (tx) => listConnectorAccounts(tx, a.org));
    expect(all.map((x) => x.id).sort()).toEqual([acc.id, next.id].sort());
    expect((await secret(a, "stripe"))?.accountId).toBe(next.id);
  });

  it("no role writes the tables directly; a row changes once and is never deleted", async () => {
    const [a] = await pair();
    const acc = await connect(a, "notion");
    const asApp = (q: ReturnType<typeof sql>) => withOrg(app, a.org, (tx) => tx.execute(q));
    await expectDbError(
      asApp(sql`update connector_accounts set label = 'x' where id = ${acc.id}`),
      /permission denied/,
    );
    await expectDbError(asApp(sql`delete from connector_accounts`), /permission denied/);
    await expectDbError(
      asApp(
        sql`insert into connector_evidence_keys (org_id, provider, object_id, action_id, verification_result_id)
              values (${a.org}, 'stripe', 're_x', ${crypto.randomUUID()}, ${crypto.randomUUID()})`,
      ),
      /permission denied/,
    );
    // The last net, as the owner: only the revoke, and no delete.
    await expectDbError(
      pgx.admin.execute(sql`update connector_accounts set label = 'x' where id = ${acc.id}`),
      /only change is the revoke/,
    );
    await expectDbError(
      pgx.admin.execute(sql`delete from connector_accounts where id = ${acc.id}`),
      /never deleted/,
    );
    await expectDbError(pgx.admin.execute(sql`truncate connector_accounts cascade`), /append-only/);
  });

  it("one provider object verifies one action per org: the key, the trigger and the verifier's look", async () => {
    const [a, b] = await pair();
    const done = async (t: DelegatedTenant) => {
      const s = await startDelegated(app, t, t.keys[0]);
      await reportDelegated(app, s, "succeeded");
      return s.action;
    };
    const store = (
      t: DelegatedTenant,
      action: string,
      result: "pass" | "fail" | "unknown",
      evidence: Record<string, unknown>,
      check = "connector_read",
    ) =>
      withOrg(pgx.admin, t.org, (tx) =>
        tx
          .insert(verificationResults)
          .values({
            orgId: t.org,
            actionId: action,
            check,
            result,
            evidence,
            checkedAt: new Date(),
          })
          .returning({ id: verificationResults.id }),
      );
    const keys = (t: DelegatedTenant) =>
      queryRows<{ provider: string; object_id: string; action_id: string }>(
        pgx.admin,
        sql`select provider, object_id, action_id from connector_evidence_keys
              where org_id = ${t.org} order by recorded_at`,
      );
    const ev = { provider: "stripe", verdict: "pass", object_id: "re_1" };
    const [a1, a2, a3, b1] = [await done(a), await done(a), await done(a), await done(b)];

    // Only a pass takes a key; a pass must name its object.
    await store(a, a1, "fail", { ...ev, verdict: "mismatch", failed: "amount" });
    await store(a, a1, "unknown", { ...ev, verdict: "unknown" });
    await store(a, a1, "pass", ev, "http_check");
    expect(await keys(a)).toEqual([]);
    await expectDbError(store(a, a1, "pass", { provider: "stripe" }), /names its provider/);
    await expectDbError(store(a, a1, "pass", { ...ev, object_id: 7 }), /names its provider/);
    await expectDbError(
      store(a, a1, "pass", { ...ev, provider: "paypal" }),
      /connector_evidence_keys_provider_known/,
    );

    // The verifier's look: free for the first action, and for the same action again.
    const pass = { check: "connector_read", result: "pass" as const, evidence: ev };
    const settle = (t: DelegatedTenant, action: string) =>
      withOrg(app, t.org, (tx) => settleConnectorObjects(tx, t.org, action, [pass]));
    expect(await settle(a, a1)).toEqual([pass]);
    await store(a, a1, "pass", ev);
    expect(await keys(a)).toEqual([{ provider: "stripe", object_id: "re_1", action_id: a1 }]);
    expect(await settle(a, a1)).toEqual([pass]);
    await store(a, a1, "pass", ev);

    // A second action of the same org naming that object: a mismatch, never a pass.
    expect(await settle(a, a2)).toEqual([
      {
        check: "connector_read",
        result: "fail",
        evidence: { ...ev, verdict: "mismatch", failed: "object_reused" },
      },
    ]);
    await expectDbError(store(a, a2, "pass", ev), /object_reused/);
    // Another object, another provider with the same id, and another org are all free.
    await store(a, a2, "pass", { ...ev, object_id: "re_2" });
    await store(a, a3, "pass", { ...ev, provider: "shopify" });
    expect(await settle(b, b1)).toEqual([pass]);
    await store(b, b1, "pass", ev);
    expect((await keys(a)).map((k) => [k.provider, k.object_id, k.action_id])).toEqual([
      ["stripe", "re_1", a1],
      ["stripe", "re_2", a2],
      ["shopify", "re_1", a3],
    ]);
    expect(await keys(b)).toEqual([{ provider: "stripe", object_id: "re_1", action_id: b1 }]);
    // B reads no key of A; a key is never changed.
    expect(
      await withOrg(app, b.org, (tx) =>
        queryRows(tx, sql`select 1 from connector_evidence_keys where org_id = ${a.org}`),
      ),
    ).toEqual([]);
    await expectDbError(pgx.admin.execute(sql`delete from connector_evidence_keys`), /append-only/);
  });

  it("two verifiers of one object at once: one action takes it, the other is told", async () => {
    const [a] = await pair();
    const ev = { provider: "notion", verdict: "pass", object_id: "page@2026-12-05T10:00:00Z" };
    const pass = { check: "connector_read", result: "pass" as const, evidence: ev };
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const s = await startDelegated(app, a, a.keys[i] ?? "");
      await reportDelegated(app, s, "succeeded");
      ids.push(s.action);
    }
    const results = await Promise.all(
      ids.map((action) =>
        withOrg(pgx.admin, a.org, async (tx) => {
          const [c] = await settleConnectorObjects(tx, a.org, action, [pass]);
          if (c === undefined) throw new Error("no check");
          await tx.insert(verificationResults).values({
            orgId: a.org,
            actionId: action,
            check: c.check,
            result: c.result,
            evidence: c.evidence,
            checkedAt: new Date(),
          });
          return c.result;
        }),
      ),
    );
    expect([...results].sort()).toEqual(["fail", "pass"]);
  });
});
