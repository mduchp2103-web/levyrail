// REAL POSTGRES (ADR-009 §2.6, F14-10): a payment report that arrives after a person resolved the action
// raises an alert when it contradicts what was counted; no count changes. Two tenants, same wallets.
import { createRegistry } from "@levyrail/actions-core";
import { x402PaymentAdapter } from "@levyrail/x402-payment";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  type X402ReportedPayment,
  actions,
  decideApproval,
  issueExecutionTokenChecked,
  proposeGenericAction,
  reportExecutionResult,
  setWalletLimit,
  transition,
  withOrg,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const BASE = "eip155:8453";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const W1 = "0x1111111111111111111111111111111111111111";
const W2 = "0x4444444444444444444444444444444444444444";
const SHOP = "0x2222222222222222222222222222222222222222";
const OTHER = "0x3333333333333333333333333333333333333333";
const registry = createRegistry([x402PaymentAdapter]);
const HOUR = 3_600_000;

describePg("a late report of a payment that a person has resolved (real Postgres)", () => {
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
    const made = [
      await delegatedTenant(pgx, `XrA${k}`, 1_000_000n),
      await delegatedTenant(pgx, `XrB${k}`, 1_000_000n),
    ] as [DelegatedTenant, DelegatedTenant];
    for (const t of made)
      for (const wallet of [W1, W2])
        await setWalletLimit(app, t.org, t.user, {
          network: BASE,
          asset: USDC,
          wallet,
          maxPerPayment: null,
          maxPerDay: 100n,
          maxPerMonth: null,
          allowedRecipients: null,
        });
    return made;
  };
  const propose = (t: DelegatedTenant, amount: bigint, wallet: string) => {
    const now = new Date();
    return withOrg(app, t.org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: t.org, agentId: t.agent },
        {
          idempotencyKey: `pay-${String(++n)}`,
          type: "x402.payment",
          payload: {
            wallet,
            network: BASE,
            asset: USDC,
            pay_to: SHOP,
            amount: amount.toString(),
            resource: "https://api.example.com/v1/report",
          },
          estimate: { amount_micros: "10", currency: "USD" },
          expiresAt: new Date(now.getTime() + HOUR),
          maxExpiresAt: new Date(now.getTime() + 7 * 24 * HOUR),
          registry,
          refuseUnderKillSwitch: true,
          apiKeyId: t.keys[0],
        },
        now,
      ),
    );
  };
  interface Started {
    t: DelegatedTenant;
    action: string;
    tokenId: string;
    tokenHash: string;
  }
  /** Proposed, approved, with its token: the agent may pay `amount` from `wallet`. */
  const start = async (t: DelegatedTenant, amount = 40n, wallet = W1): Promise<Started> => {
    const action = (await propose(t, amount, wallet)).actionId;
    await withOrg(app, t.org, async (tx) => {
      const [a] = await tx
        .select({ h: actions.snapshotHash })
        .from(actions)
        .where(sql`${actions.id} = ${action}`);
      await decideApproval(
        tx,
        { orgId: t.org, userId: t.user },
        action,
        { decision: "approve", snapshotHash: a?.h ?? "" },
        new Date(),
      );
    });
    const tokenId = crypto.randomUUID();
    const tokenHash = hex(`token:${action}`);
    await issueExecutionTokenChecked(
      app,
      t.org,
      {
        actionId: action,
        tokenId,
        apiKeyId: t.keys[0],
        kid: "k1",
        tokenHash,
        expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
        idempotencyKey: `issue:${action}`,
      },
      new Date(),
    );
    return { t, action, tokenId, tokenHash };
  };
  const paid = (over: Partial<X402ReportedPayment> = {}): X402ReportedPayment => ({
    network: BASE,
    asset: USDC,
    payer: W1,
    payTo: SHOP,
    amount: 40n,
    transaction: `0x${"ab".repeat(32)}`,
    ...over,
  });
  const report = (
    s: Started,
    outcome: "succeeded" | "failed" | "unknown",
    x402?: X402ReportedPayment,
    transaction = x402?.transaction ?? null,
  ) =>
    withOrg(app, s.t.org, (tx) =>
      reportExecutionResult(tx, {
        actionId: s.action,
        tokenId: s.tokenId,
        tokenHash: s.tokenHash,
        apiKeyId: s.t.keys[0],
        outcome,
        externalActionId: transaction,
        cost: { state: "unknown" },
        idempotencyKey: `report:${s.action}`,
        fingerprint: hex(`body:${s.action}`),
        ...(x402 === undefined ? {} : { x402 }),
      }),
    );
  const stored = async (action: string) => {
    const reports = await queryRows<{
      network: string;
      asset: string;
      payer: string;
      pay_to: string;
      amount: string;
      mismatch: string[];
    }>(
      pgx.admin,
      sql`select network, asset, payer, pay_to, amount::text, mismatch from x402_reports
          where action_id = ${action}::uuid`,
    );
    const spend = (
      await queryRows<{ kind: string; counted_amount: string | null }>(
        pgx.admin,
        sql`select kind, counted_amount::text from wallet_spend_events
            where action_id = ${action}::uuid order by recorded_at, kind`,
      )
    ).map((r) => (r.counted_amount === null ? r.kind : `${r.kind}:${r.counted_amount}`));
    const alerts = await queryRows<{
      rule: string;
      api_key_id: string;
      org_id: string;
      ks: string | null;
    }>(
      pgx.admin,
      sql`select rule, api_key_id, org_id, kill_switch_id as ks from anomaly_alerts
          where action_id = ${action}::uuid`,
    );
    return { reports, spend, alerts };
  };
  const TX = `0x${"ab".repeat(32)}`;
  const resolve = (s: Started, to: "SUCCEEDED" | "FAILED") =>
    withOrg(app, s.t.org, (tx) =>
      transition(
        tx,
        s.t.org,
        s.action,
        "execution",
        "UNKNOWN",
        to,
        { kind: "user", id: s.t.user },
        "operator",
        new Date(),
        to === "FAILED" ? "confirmed_not_written" : "confirmed_executed",
        to === "FAILED" ? { note: "checked", evidence: "checked" } : { note: "checked" },
      ),
    );
  /** A payment of 40 whose outcome nobody reported, resolved by a person. */
  const resolved = async (t: DelegatedTenant, to: "SUCCEEDED" | "FAILED", wallet = W1) => {
    const s = await start(t, 40n, wallet);
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update execution_tokens set issued_at = date_trunc('second', now()) - interval '10 minutes', expires_at = date_trunc('second', now()) - interval '5 minutes' where id = ${s.tokenId}::uuid`,
      );
    });
    await withOrg(app, t.org, (tx) =>
      tx.execute(sql`select expire_execution_token(${s.action}::uuid)`),
    );
    await resolve(s, to);
    return s;
  };
  const counts = (t: DelegatedTenant) =>
    queryRows(
      pgx.admin,
      sql`select * from wallet_spend_events where org_id = ${t.org}::uuid order by id`,
    );
  const alertOf = (s: Started) => [
    { rule: "x402_report_mismatch", api_key_id: s.t.keys[0], org_id: s.t.org, ks: null },
  ];

  it("after a release: a report that says money may have left raises one alert, and no count changes", async () => {
    for (const t of await pair()) {
      for (const send of [
        (s: Started) => report(s, "succeeded", paid()),
        (s: Started) => report(s, "failed", paid()),
        (s: Started) => report(s, "unknown", paid()),
        (s: Started) => report(s, "failed", undefined, TX),
        (s: Started) => report(s, "unknown", undefined, TX),
        // another recipient as well: still one alert
        (s: Started) => report(s, "succeeded", paid({ payTo: OTHER })),
      ]) {
        const s = await resolved(t, "FAILED");
        const before = await counts(t);
        await send(s);
        expect((await stored(s.action)).alerts).toEqual(alertOf(s));
        expect(await counts(t)).toEqual(before);
      }
    }
  });

  it("after a release: nothing paid, or no transaction named, raises nothing", async () => {
    for (const t of await pair()) {
      for (const send of [
        (s: Started) => report(s, "failed"),
        (s: Started) => report(s, "unknown"),
        (s: Started) => report(s, "succeeded", paid({ amount: 0n })),
      ]) {
        const s = await resolved(t, "FAILED");
        await send(s);
        expect((await stored(s.action)).alerts).toEqual([]);
      }
    }
  });

  it("after a spend: only more than was counted, on the approved network, asset and wallet", async () => {
    for (const t of await pair()) {
      for (const [amount, alerts] of [
        [41n, true],
        [40n, false],
        [39n, false],
      ] as const) {
        const s = await resolved(t, "SUCCEEDED", amount === 41n ? W1 : W2);
        const before = await counts(t);
        await report(s, "succeeded", paid({ amount, payer: amount === 41n ? W1 : W2 }));
        const got = await stored(s.action);
        expect(got.spend).toEqual(["HELD", "SPENT:40"]);
        expect(got.alerts, String(amount)).toEqual(alerts ? alertOf(s) : []);
        expect(await counts(t)).toEqual(before);
      }
    }
  });

  it("a report in time is as before: a higher amount is counted and raises nothing", async () => {
    for (const t of await pair()) {
      const s = await start(t);
      await report(s, "succeeded", paid({ amount: 45n }));
      expect(await stored(s.action)).toMatchObject({ spend: ["HELD", "SPENT:45"], alerts: [] });
      const failed = await start(t, 40n, W2);
      await report(failed, "failed");
      expect(await stored(failed.action)).toMatchObject({
        spend: ["HELD", "RELEASED"],
        alerts: [],
      });
    }
  });
});
