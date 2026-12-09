// REAL POSTGRES (ADR-009 §2.7; docs/debut/f6-x402-wallet-limit-spec.md §5, §7 item 8) under role
// levyrail_app: what the receipt's `x402` block is read from. Every case makes its own two
// tenants (A, B) with the same wallets.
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
  readX402Receipt,
  reportExecutionResult,
  setWalletLimit,
  transition,
  withOrg,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

const BASE = "eip155:8453";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const W1 = "0x1111111111111111111111111111111111111111";
const W2 = "0x4444444444444444444444444444444444444444";
const SHOP = "0x2222222222222222222222222222222222222222";
const OTHER = "0x3333333333333333333333333333333333333333";
const registry = createRegistry([x402PaymentAdapter]);
const HOUR = 3_600_000;
const upper = (a: string) => a.toUpperCase().replace("0X", "0x");

describePg("the x402 block of a receipt (real Postgres)", () => {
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
      await delegatedTenant(pgx, `XcA${k}`, 1_000_000n),
      await delegatedTenant(pgx, `XcB${k}`, 1_000_000n),
    ] as [DelegatedTenant, DelegatedTenant];
    for (const t of made)
      for (const wallet of [W1, W2])
        await setWalletLimit(app, t.org, t.user, {
          network: BASE,
          asset: USDC,
          wallet,
          maxPerPayment: 80n,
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
  ) =>
    withOrg(app, s.t.org, (tx) =>
      reportExecutionResult(tx, {
        actionId: s.action,
        tokenId: s.tokenId,
        tokenHash: s.tokenHash,
        apiKeyId: s.t.keys[0],
        outcome,
        externalActionId: x402?.transaction ?? null,
        cost: { state: "unknown" },
        idempotencyKey: `report:${s.action}`,
        fingerprint: hex(`body:${s.action}`),
        ...(x402 === undefined ? {} : { x402 }),
      }),
    );
  const read = (t: DelegatedTenant, action: string) =>
    withOrg(app, t.org, (tx) => readX402Receipt(tx, action));
  const today = () => new Date().toISOString().slice(0, 10);
  const held = (wallet: string, amount: bigint, leftToday: bigint) => ({
    wallet,
    network: BASE,
    asset: USDC,
    payTo: SHOP,
    amount,
    limit: {
      maxPerPayment: 80n,
      maxPerDay: 100n,
      maxPerMonth: null,
      leftToday,
      leftThisMonth: null,
    },
    countedDay: today(),
    state: "held",
    countedAmount: null,
    reported: null,
    mismatch: [],
  });

  it("a held payment: the payment, the limit that applied and what was left after it", async () => {
    const [a, b] = await pair();
    const day = today();
    const first = (await propose(a, 40n, W1)).actionId;
    const second = (await propose(a, 25n, W1)).actionId;
    const other = (await propose(a, 70n, W2)).actionId;
    const ofB = (await propose(b, 10n, W1)).actionId;
    if (day !== today()) return; // the UTC day turned during the case: nothing to compare
    expect(await read(a, first)).toEqual(held(W1, 40n, 60n));
    expect(await read(a, second)).toEqual(held(W1, 25n, 35n));
    expect(await read(a, other)).toEqual(held(W2, 70n, 30n));
    expect(await read(b, ofB)).toEqual(held(W1, 10n, 90n));
    // Another tenant's action, and an action that does not exist, read as no block.
    expect(await read(b, first)).toBeNull();
    expect(await read(a, ofB)).toBeNull();
    expect(await read(a, crypto.randomUUID())).toBeNull();
  });

  it("a later change of the limit does not change the block", async () => {
    const [a] = await pair();
    const day = today();
    const action = (await propose(a, 40n, W1)).actionId;
    await setWalletLimit(app, a.org, a.user, {
      network: BASE,
      asset: USDC,
      wallet: W1,
      maxPerPayment: 50n,
      maxPerDay: 60n,
      maxPerMonth: 1000n,
      allowedRecipients: [SHOP],
    });
    if (day !== today()) return;
    expect(await read(a, action)).toEqual(held(W1, 40n, 60n));
  });

  it("spent: the report as stored, the fields that differ and what was counted", async () => {
    const [a, b] = await pair();
    const equal = await start(a, 40n);
    const differs = await start(a, 40n, W2);
    const silent = await start(b, 40n);
    const tx1 = `0x${"cd".repeat(32)}`;
    await report(
      equal,
      "succeeded",
      paid({ asset: upper(USDC), payer: upper(W1), payTo: upper(SHOP), transaction: tx1 }),
    );
    await report(differs, "succeeded", paid({ payer: W2, payTo: OTHER, amount: 70n }));
    // "succeeded" without the block is refused (ADR-009 §2.6, #845 item 1); the one way to a
    // spent hold with nothing reported is a person resolving an unknown outcome.
    await expect(report(silent, "succeeded")).rejects.toMatchObject({ code: "report_invalid" });
    await report(silent, "unknown");
    await withOrg(app, b.org, (tx) =>
      transition(
        tx,
        b.org,
        silent.action,
        "execution",
        "UNKNOWN",
        "SUCCEEDED",
        { kind: "user", id: b.user },
        "operator",
        new Date(),
        "confirmed_executed",
        { note: "checked" },
      ),
    );
    expect(await read(a, equal.action)).toMatchObject({
      state: "spent",
      countedAmount: 40n,
      reported: {
        network: BASE,
        asset: USDC,
        payer: W1,
        payTo: SHOP,
        amount: 40n,
        transaction: tx1,
      },
      mismatch: [],
    });
    expect(await read(a, differs.action)).toMatchObject({
      wallet: W2,
      payTo: SHOP,
      amount: 40n,
      state: "spent",
      countedAmount: 70n,
      reported: { payer: W2, payTo: OTHER, amount: 70n },
      mismatch: ["pay_to", "amount"],
    });
    // Resolved by a person: spent on the approved amount, nothing reported.
    expect(await read(b, silent.action)).toMatchObject({
      state: "spent",
      countedAmount: 40n,
      reported: null,
      mismatch: [],
    });
    expect(await read(b, equal.action)).toBeNull();
  });

  it("released: a failed payment keeps its report and counts nothing", async () => {
    const [a] = await pair();
    const failed = await start(a, 30n);
    const rejected = (await propose(a, 20n, W2)).actionId;
    await report(failed, "failed", paid({ amount: 30n }));
    // ADR-009 §2.5 as amended on 8/12/2026 (0080): the block names a transaction, so this
    // report holds the amount until a person says nothing was written. Before the amendment the
    // report alone released it; what this case checks (a released payment keeps its report and
    // counts nothing) is unchanged.
    expect(await read(a, failed.action)).toMatchObject({
      state: "held",
      countedAmount: null,
      reported: { amount: 30n },
    });
    await withOrg(app, a.org, (tx) =>
      transition(
        tx,
        a.org,
        failed.action,
        "execution",
        "UNKNOWN",
        "FAILED",
        { kind: "user", id: a.user },
        "operator",
        new Date(),
        "confirmed_not_written",
        { note: "checked", evidence: "checked" },
      ),
    );
    await withOrg(app, a.org, async (tx) => {
      const [row] = await tx
        .select({ h: actions.snapshotHash })
        .from(actions)
        .where(sql`${actions.id} = ${rejected}`);
      await decideApproval(
        tx,
        { orgId: a.org, userId: a.user },
        rejected,
        { decision: "reject", snapshotHash: row?.h ?? "" },
        new Date(),
      );
    });
    expect(await read(a, failed.action)).toMatchObject({
      state: "released",
      countedAmount: null,
      reported: { amount: 30n },
      mismatch: [],
    });
    expect(await read(a, rejected)).toMatchObject({
      state: "released",
      countedAmount: null,
      reported: null,
    });
  });
});
