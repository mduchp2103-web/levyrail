// REAL POSTGRES, F3 §2.3 (docs/debut/f3-whitelabel-report-spec.md; docs/api-spec-v1.md §4.12;
// founder 7/12, #278 7485017170 item 6): where a figure of `readMonthlyReport` comes from. The
// metered cost splits into what the customer's side said (the agent's result report, or a person
// who settled an UNKNOWN at the hold) and what Levyrail's gateway measured; the reconciled cost
// is the one read from a provider's bill. An x402 payment is listed apart, in its asset's atomic
// units, as the agent reported it (F6 D3: no on-chain check in version 1). Two tenants (A, B),
// each with its own site, budget, keys and wallets; reads run as levyrail_app.
import { createRegistry } from "@levyrail/actions-core";
import { x402PaymentAdapter } from "@levyrail/x402-payment";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actions,
  cmsDrafts,
  costEntries,
  costEvents,
  costReservations,
  decideApproval,
  issueExecutionTokenChecked,
  modelOperations,
  proposeGenericAction,
  readMonthlyReport,
  reportExecutionResult,
  setWalletLimit,
  settleUnknown,
  usageRecords,
  withOrg,
  withOrgSnapshot,
} from "../src/index.js";
import { action, hex, workflow } from "./action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

const PRICE = "anthropic/claude-haiku-5-5/2026-11-25";
const THIS = new Date().toISOString().slice(0, 7);
const HOUR = 3_600_000;
const BASE = "eip155:8453";
const SEPOLIA = "eip155:84532";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
/** USDC of Base Sepolia (packages/assets/registry/assets.yaml), a test token. */
const TEST_USDC = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";
const usdcOf = (network: string) => (network === BASE ? USDC : TEST_USDC);
const W1 = "0x1111111111111111111111111111111111111111";
const SHOP = "0x2222222222222222222222222222222222222222";
const registry = createRegistry([x402PaymentAdapter]);
const used = (micros: string, id: string) =>
  ({ state: "reported", items: [{ provider: "acme", providerRequestId: id, amountMicros: micros }] }) as const; // prettier-ignore

describePg("monthly report: where a cost comes from (F3 §2.3, real Postgres)", () => {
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
      await delegatedTenant(pgx, `MsA${k}`, 100_000_000n),
      await delegatedTenant(pgx, `MsB${k}`, 100_000_000n),
    ];
  };
  const read = (t: DelegatedTenant) =>
    withOrgSnapshot(app, t.org, (tx) => readMonthlyReport(tx, { month: THIS, limit: 500 }));

  /** A managed action whose workflow's generation Levyrail's gateway metered, then maybe billed. */
  const generated = async (t: DelegatedTenant, billed: boolean) => {
    const key = String(++n);
    // A fresh free draft of the tenant's site for each workflow.
    await pgx.admin.insert(cmsDrafts).values({ orgId: t.org, siteId: t.site, postId: `9${key}` });
    const w = await withOrg(app, t.org, (tx) => workflow(tx, t, `w-${key}`));
    const a = await withOrg(app, t.org, (tx) => action(tx, t, w, `a-${key}`));
    const db = pgx.admin;
    const op = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(modelOperations)
        .values({
          orgId: t.org,
          workflowId: w.id,
          provider: "anthropic",
          model: "claude-haiku-5-5",
          priceVersionId: PRICE,
          maxInputTokens: 1_000_000,
          maxOutputTokens: 4_000,
          costCapMicros: 510_000n,
        })
        .returning();
      if (row === undefined) throw new Error("no operation");
      await tx.insert(costReservations).values({
        orgId: t.org,
        budgetId: t.budget,
        operationId: row.id,
        amountMicros: 510_000n,
        expiresAt: new Date(Date.now() + HOUR),
      });
      return row;
    });
    const row = { orgId: t.org, operationId: op.id, occurredAt: new Date() };
    await db.insert(costEvents).values({ ...row, fromStatus: "RESERVED", toStatus: "PENDING" });
    await db.transaction(async (tx) => {
      const [usage] = await tx
        .insert(usageRecords)
        .values({
          ...row,
          provider: "anthropic",
          providerRequestId: `req_${op.id}`,
          inputTokens: 1,
          outputTokens: 1,
        })
        .returning();
      // 25001/3 micro-units, measured by the gateway: shown rounded up (8334).
      await tx.insert(costEntries).values({
        ...row,
        currency: "USD",
        kind: "metered",
        amountNum: 25_001n,
        amountDen: 3n,
        sourceRef: `usage:${usage?.id ?? ""}`,
      });
      await tx.insert(costEvents).values({ ...row, fromStatus: "PENDING", toStatus: "METERED" });
    });
    if (billed)
      await db.transaction(async (tx) => {
        await tx.insert(costEntries).values({
          ...row,
          currency: "USD",
          kind: "reconciled",
          amountNum: 8_400n,
          amountDen: 1n,
          sourceRef: "bill",
          level: "project_period",
        });
        await tx
          .insert(costEvents)
          .values({ ...row, fromStatus: "METERED", toStatus: "RECONCILED" });
      });
    return a.id;
  };

  it("splits the metered cost into self-reported and measured; reconciled is the billed one", async () => {
    const [a, b] = await pair();
    // The agent reports 300 for s1; s2 ends UNKNOWN and a person charges it at its hold (1000).
    const s1 = await startDelegated(app, a, a.keys[0]);
    await reportDelegated(app, s1, "succeeded", used("300", "r1"));
    const s2 = await startDelegated(app, a, a.keys[0]);
    await reportDelegated(app, s2, "unknown");
    await withOrg(app, a.org, (tx) =>
      settleUnknown(tx, {
        operationId: s2.op,
        userId: a.user,
        decision: "charged_at_cap",
        note: "NOTE-x paid by phone",
      }),
    );
    const measured = await generated(a, false);
    const billed = await generated(a, true);
    const sb = await startDelegated(app, b, b.keys[0]);
    await reportDelegated(app, sb, "succeeded", used("7", "r1"));

    const out = await read(a);
    expect(out.cost).toEqual([
      {
        currency: "USD",
        meteredMicros: 9_634n,
        selfReportedMicros: 1_300n,
        measuredMicros: 8_334n,
        reconciledMicros: 8_400n,
        pendingActions: 0,
      },
    ]);
    const c = out.cost[0];
    expect(c && c.selfReportedMicros + c.measuredMicros).toBe(c?.meteredMicros);
    const byId = new Map(out.rows.map((r) => [r.actionId, r.cost]));
    expect(byId.get(s1.action)).toEqual({
      state: "metered",
      amountMicros: 300n,
      selfReportedMicros: 300n,
      currency: "USD",
    });
    expect(byId.get(s2.action)).toEqual({
      state: "metered",
      amountMicros: 1_000n,
      selfReportedMicros: 1_000n,
      currency: "USD",
    });
    expect(byId.get(measured)).toEqual({
      state: "metered",
      amountMicros: 8_334n,
      selfReportedMicros: 0n,
      currency: "USD",
    });
    expect(byId.get(billed)).toEqual({
      state: "reconciled",
      amountMicros: 8_400n,
      selfReportedMicros: 0n,
      currency: "USD",
    });
    expect(JSON.stringify(out, (_k, v: unknown) => (typeof v === "bigint" ? `${v}` : v))).not.toContain("NOTE-x"); // prettier-ignore
    expect(out.x402Payments).toEqual([]);

    const forB = await read(b);
    expect(forB.cost).toEqual([
      {
        currency: "USD",
        meteredMicros: 7n,
        selfReportedMicros: 7n,
        measuredMicros: 0n,
        reconciledMicros: 0n,
        pendingActions: 0,
      },
    ]);
    expect(forB.rows.map((r) => r.actionId)).toEqual([sb.action]);
  });

  // x402: proposed, approved, token issued, reported with its block (the path of 0062's tests).
  const pay = async (
    t: DelegatedTenant,
    amount: bigint,
    outcome: "succeeded" | "failed",
    network = BASE,
  ) => {
    const now = new Date();
    const actionId = (
      await withOrg(app, t.org, (tx) =>
        proposeGenericAction(
          tx,
          { orgId: t.org, agentId: t.agent },
          {
            idempotencyKey: `pay-${String(++n)}`,
            type: "x402.payment",
            payload: {
              wallet: W1,
              network,
              asset: usdcOf(network),
              pay_to: SHOP,
              amount: (amount > 1_000_000n ? 1_000_000n : amount).toString(),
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
      )
    ).actionId;
    await withOrg(app, t.org, async (tx) => {
      const [row] = await tx
        .select({ h: actions.snapshotHash })
        .from(actions)
        .where(sql`${actions.id} = ${actionId}`);
      await decideApproval(
        tx,
        { orgId: t.org, userId: t.user },
        actionId,
        { decision: "approve", snapshotHash: row?.h ?? "" },
        new Date(),
      );
    });
    const tokenId = crypto.randomUUID();
    const tokenHash = hex(`token:${actionId}`);
    await issueExecutionTokenChecked(
      app,
      t.org,
      {
        actionId,
        tokenId,
        apiKeyId: t.keys[0],
        kid: "k1",
        tokenHash,
        expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
        idempotencyKey: `issue:${actionId}`,
      },
      new Date(),
    );
    await withOrg(app, t.org, (tx) =>
      reportExecutionResult(tx, {
        actionId,
        tokenId,
        tokenHash,
        apiKeyId: t.keys[0],
        outcome,
        externalActionId: null,
        cost: { state: "unknown" },
        idempotencyKey: `report:${actionId}`,
        fingerprint: hex(`body:${actionId}`),
        x402: {
          network,
          asset: usdcOf(network),
          payer: W1,
          payTo: SHOP,
          amount,
          transaction: `0x${"ab".repeat(32)}`,
        },
      }),
    );
    return actionId;
  };

  it("lists x402 payments per network and asset as reported, succeeded reports only", async () => {
    const [a, b] = await pair();
    for (const t of [a, b])
      for (const network of [BASE, SEPOLIA])
        await setWalletLimit(app, t.org, t.user, {
          network,
          asset: usdcOf(network),
          wallet: W1,
          maxPerPayment: null,
          maxPerDay: 10n ** 30n,
          maxPerMonth: null,
          allowedRecipients: null,
        });
    await pay(a, 40n, "succeeded");
    // An amount past 2^64: summed exactly, never through a JS number.
    await pay(a, 2n ** 70n, "succeeded");
    await pay(a, 30n, "failed");
    await pay(a, 5n, "succeeded", SEPOLIA);
    await pay(b, 99n, "succeeded");

    const out = await read(a);
    expect(out.x402Payments).toEqual([
      { network: BASE, asset: USDC, amount: 2n ** 70n + 40n, payments: 2 },
      { network: SEPOLIA, asset: TEST_USDC, amount: 5n, payments: 1 },
    ]);
    expect((await read(b)).x402Payments).toEqual([
      { network: BASE, asset: USDC, amount: 99n, payments: 1 },
    ]);
  });

  it("an x402 payment of a sandbox action is not listed, as the totals and the cost leave sandbox actions out (ADR-014 §2.2, §8)", async () => {
    const [a, b] = await pair();
    for (const t of [a, b])
      await setWalletLimit(app, t.org, t.user, {
        network: BASE,
        asset: USDC,
        wallet: W1,
        maxPerPayment: null,
        maxPerDay: 10n ** 30n,
        maxPerMonth: null,
        allowedRecipients: null,
      });
    await pay(a, 7n, "succeeded");
    const sandboxed = await pay(a, 1000n, "succeeded");
    await pay(b, 99n, "succeeded");
    // The DB owner flips the column, which no API path can do (ADR-014 §8), to build a sandbox action
    // with an x402 report.
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`update actions set sandbox = true where id = ${sandboxed}::uuid`);
    });
    const out = await read(a);
    expect(out.totals.proposed).toBe(1);
    expect(out.x402Payments).toEqual([{ network: BASE, asset: USDC, amount: 7n, payments: 1 }]);
    // The other tenant is untouched.
    expect((await read(b)).x402Payments).toEqual([
      { network: BASE, asset: USDC, amount: 99n, payments: 1 },
    ]);
  });
});
