// REAL POSTGRES: migration 0101 (issue #771): what a wallet counts in a month stays below 10^78,
// so every total `listWalletLimits` returns fits the 78 digits of an amount, also when no limit
// is set. Tenants A and B use the SAME wallet address; each has its own count.
import { createRegistry } from "@levyrail/actions-core";
import { x402PaymentAdapter } from "@levyrail/x402-payment";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  WalletRefused,
  actions,
  cancelAction,
  decideApproval,
  issueExecutionTokenChecked,
  listWalletLimits,
  proposeGenericAction,
  reportExecutionResult,
  setWalletLimit,
  withOrg,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const BASE = "eip155:84532";
const USDC = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";
const W1 = "0x1111111111111111111111111111111111111111";
const SHOP = "0x2222222222222222222222222222222222222222";
const registry = createRegistry([x402PaymentAdapter]);
const HOUR = 3_600_000;
/** The largest amount one payment can state: 2^256 - 1 (78 digits). */
const MAX = 2n ** 256n - 1n;
/** The first number of 79 digits. */
const BOUND = 10n ** 78n;

describePg("a wallet's month count stays below 10^78 (0101, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let a: DelegatedTenant;
  let b: DelegatedTenant;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    a = await delegatedTenant(pgx, "WbA", 1_000_000n);
    b = await delegatedTenant(pgx, "WbB", 1_000_000n);
    // No limit at all on the wallet, in both orgs.
    for (const t of [a, b])
      await setWalletLimit(app, t.org, t.user, {
        network: BASE,
        asset: USDC,
        wallet: W1,
        maxPerPayment: null,
        maxPerDay: null,
        maxPerMonth: null,
        allowedRecipients: null,
      });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const pay = (t: DelegatedTenant, amount: bigint) => {
    const now = new Date();
    return withOrg(app, t.org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: t.org, agentId: t.agent },
        {
          idempotencyKey: `bound-${String(++n)}`,
          type: "x402.payment",
          payload: {
            wallet: W1,
            network: BASE,
            asset: USDC,
            pay_to: SHOP,
            amount: amount.toString(),
            resource: "https://api.example.com/v1/report",
          },
          estimate: { amount_micros: "0", currency: "USD" },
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
  const refused = async (p: Promise<unknown>): Promise<WalletRefused> => {
    try {
      await p;
    } catch (e) {
      if (e instanceof WalletRefused) return e;
      throw e;
    }
    throw new Error("the proposal was admitted");
  };
  const rows = async (t: DelegatedTenant) =>
    (
      await queryRows<{ actions: number; spend: number }>(
        pgx.admin,
        sql`select (select count(*)::int from actions where org_id = ${t.org}::uuid) as actions,
                   (select count(*)::int from wallet_spend where org_id = ${t.org}::uuid) as spend`,
      )
    )[0];
  const totals = async (t: DelegatedTenant) => {
    const [w] = (await withOrg(app, t.org, (tx) => listWalletLimits(tx, t.org))).data;
    if (w === undefined) throw new Error("the wallet has no limits row");
    return w.totals;
  };

  it("holds up to 10^78 - 1 are admitted, one unit more is refused as the monthly limit, for A only", async () => {
    const held: string[] = [];
    for (let i = 0; i < 8; i++) held.push((await pay(a, MAX)).actionId);
    // Exactly the last amount that fits: the count is then 10^78 - 1.
    const last = BOUND - 1n - 8n * MAX;
    expect(last > 0n && last <= MAX).toBe(true);
    held.push((await pay(a, last)).actionId);
    const before = await rows(a);
    expect(before).toEqual({ actions: 9, spend: 9 });

    const r = await refused(pay(a, 1n));
    expect([r.code, r.limit, r.held]).toEqual(["wallet_limit_exceeded", "per_month", BOUND - 1n]);
    // The refusal wrote nothing.
    expect(await rows(a)).toEqual(before);

    // Every total of the wallet still has at most 78 digits and reads back.
    const t = await totals(a);
    expect(t.heldThisMonth).toBe(BOUND - 1n);
    expect(t.heldToday).toBe(BOUND - 1n);
    for (const v of [t.heldToday, t.spentToday, t.heldThisMonth, t.spentThisMonth])
      expect(v.toString().length).toBeLessThanOrEqual(78);

    // B uses the same address and has its own count.
    await pay(b, MAX);
    expect((await totals(b)).heldThisMonth).toBe(MAX);
    expect(await rows(b)).toEqual({ actions: 1, spend: 1 });

    // Once a hold of A is released, that room is free again.
    await withOrg(app, a.org, (tx) =>
      cancelAction(tx, { orgId: a.org, agentId: a.agent }, held[8] ?? "", new Date()),
    );
    await pay(a, last);
    expect((await totals(a)).heldThisMonth).toBe(BOUND - 1n);
    expect((await refused(pay(a, 1n))).limit).toBe("per_month");
  });

  it("a monthly limit below the bound still decides first, with the same answer", async () => {
    const c = await delegatedTenant(pgx, "WbC", 1_000_000n);
    await setWalletLimit(app, c.org, c.user, {
      network: BASE,
      asset: USDC,
      wallet: W1,
      maxPerPayment: null,
      maxPerDay: null,
      maxPerMonth: 10n,
      allowedRecipients: null,
    });
    await pay(c, 10n);
    const r = await refused(pay(c, 1n));
    expect([r.code, r.limit, r.held]).toEqual(["wallet_limit_exceeded", "per_month", 10n]);
  });
  /** Approves the payment `action` of `t`, takes its token and reports it paid at `amount`. */
  const settle = async (t: DelegatedTenant, action: string, amount: bigint) => {
    await withOrg(app, t.org, async (tx) => {
      const [row] = await tx
        .select({ h: actions.snapshotHash })
        .from(actions)
        .where(sql`${actions.id} = ${action}`);
      await decideApproval(
        tx,
        { orgId: t.org, userId: t.user },
        action,
        { decision: "approve", snapshotHash: row?.h ?? "" },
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
    const transaction = `0x${hex(`tx:${action}`).slice(0, 64)}`;
    await withOrg(app, t.org, (tx) =>
      reportExecutionResult(tx, {
        actionId: action,
        tokenId,
        tokenHash,
        apiKeyId: t.keys[0],
        outcome: "succeeded",
        externalActionId: transaction,
        cost: { state: "unknown" },
        idempotencyKey: `report:${action}`,
        fingerprint: hex(`body:${action}`),
        x402: { network: BASE, asset: USDC, payer: W1, payTo: SHOP, amount, transaction },
      }),
    );
  };

  it("a report above its hold can take what was spent past the bound: the read states 10^78 - 1, the events keep the count (C4 on #1217)", async () => {
    const d = await delegatedTenant(pgx, "WbD", 1_000_000n);
    const e = await delegatedTenant(pgx, "WbE", 1_000_000n);
    for (const t of [d, e])
      await setWalletLimit(app, t.org, t.user, {
        network: BASE,
        asset: USDC,
        wallet: W1,
        maxPerPayment: null,
        maxPerDay: null,
        maxPerMonth: null,
        allowedRecipients: null,
      });
    // Eight holds of the largest amount and one of 1: admitted, 8 * MAX + 1 is below the bound.
    const big: string[] = [];
    for (let i = 0; i < 8; i++) big.push((await pay(d, MAX)).actionId);
    const small = (await pay(d, 1n)).actionId;
    for (const id of big) await settle(d, id, MAX);
    // The payment approved for 1 is reported at the largest amount: recorded, and counted.
    await settle(d, small, MAX);

    const counted = await queryRows<{ n: number; total: string }>(
      pgx.admin,
      sql`select count(*)::int as n, sum(counted_amount)::text as total from wallet_spend_events
          where org_id = ${d.org}::uuid and kind = 'SPENT'`,
    );
    expect(counted).toEqual([{ n: 9, total: (9n * MAX).toString() }]);
    expect(9n * MAX >= BOUND).toBe(true);

    const t = await totals(d);
    expect(t.spentThisMonth).toBe(BOUND - 1n);
    expect(t.spentToday).toBe(BOUND - 1n);
    expect([t.heldToday, t.heldThisMonth]).toEqual([0n, 0n]);
    // No further hold this month, not even of one unit.
    expect((await refused(pay(d, 1n))).limit).toBe("per_month");

    // E, same wallet address: its own count, stated exactly.
    await settle(e, (await pay(e, 1n)).actionId, 7n);
    const te = await totals(e);
    expect([te.spentThisMonth, te.spentToday]).toEqual([7n, 7n]);
    await pay(e, MAX);
  });
});
