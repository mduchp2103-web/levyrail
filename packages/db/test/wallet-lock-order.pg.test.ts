// F14-9 (ADR-004a §2, "cannot deadlock"): the budget is locked before the wallet's limits on every path. A
// proposal takes them in that order; the approval and the token of an x402.payment took the wallet first,
// so payments of one wallet at the same time ended each other (`40P01`). Two orgs, real Postgres.
import { createRegistry } from "@levyrail/actions-core";
import { x402PaymentAdapter } from "@levyrail/x402-payment";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  type WalletLimitInput,
  actions,
  decideApproval,
  issueExecutionTokenChecked,
  proposeGenericAction,
  setWalletLimit,
  withOrg,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const BASE = "eip155:8453";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const W1 = "0x1111111111111111111111111111111111111111";
const SHOP = "0x2222222222222222222222222222222222222222";
const registry = createRegistry([x402PaymentAdapter]);
const HOUR = 3_600_000;
const OPEN = {
  maxPerPayment: 100n,
  maxPerDay: 100_000n,
  maxPerMonth: 100_000n,
  allowedRecipients: [SHOP],
};

describePg("the budget is locked before the wallet's limits (F14-9, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let a: DelegatedTenant;
  let b: DelegatedTenant;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    a = await delegatedTenant(pgx, "LockA", 1_000_000n);
    b = await delegatedTenant(pgx, "LockB", 1_000_000n);
    for (const t of [a, b]) await limit(t);
  });
  afterAll(async () => {
    await pgx.close();
  });

  const limit = (t: DelegatedTenant, over: Partial<WalletLimitInput> = {}) =>
    setWalletLimit(app, t.org, t.user, {
      network: BASE,
      asset: USDC,
      wallet: W1,
      ...OPEN,
      ...over,
    });
  const pay = (t: DelegatedTenant, amount: bigint) => {
    const now = new Date();
    return withOrg(app, t.org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: t.org, agentId: t.agent },
        {
          idempotencyKey: `pay-${String(++n)}`,
          type: "x402.payment",
          payload: {
            wallet: W1,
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
    ).then((p) => p.actionId);
  };
  const approve = (t: DelegatedTenant, action: string) =>
    withOrg(app, t.org, async (tx) => {
      const [a] = await tx
        .select({ h: actions.snapshotHash })
        .from(actions)
        .where(sql`${actions.id} = ${action}`);
      return decideApproval(
        tx,
        { orgId: t.org, userId: t.user },
        action,
        { decision: "approve", snapshotHash: a?.h ?? "" },
        new Date(),
      );
    });
  const tokenInput = (t: DelegatedTenant, action: string) => ({
    actionId: action,
    tokenId: crypto.randomUUID(),
    apiKeyId: t.keys[0],
    kid: "k1",
    tokenHash: hex(`token:${action}:${String(++n)}`),
    expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
    idempotencyKey: `issue:${action}`,
  });
  const token = (t: DelegatedTenant, action: string) =>
    issueExecutionTokenChecked(app, t.org, tokenInput(t, action), new Date());
  /**
   * A proposal of `t` between its two locks: it holds the budget. `other` starts and waits; true when the
   * proposal can then take the wallet's row, false when `other` holds it: each would wait for the other.
   */
  const between = async (t: DelegatedTenant, other: () => Promise<unknown>) => {
    let started: Promise<unknown> = Promise.resolve();
    const free = await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`select 1 from budgets where org_id = ${t.org}::uuid for update`);
      started = other();
      const at = { done: false };
      void started.finally(() => (at.done = true)).catch(() => undefined);
      for (;;) {
        const [w] = await queryRows<{ c: number }>(
          pgx.admin,
          sql`select count(*)::int as c from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`,
        );
        if ((w?.c ?? 0) > 0) break;
        if (at.done) throw new Error("it did not wait for the budget");
        await new Promise((r) => setTimeout(r, 10));
      }
      const got = await queryRows(
        tx,
        sql`select 1 from wallet_limits where org_id = ${t.org}::uuid for update skip locked`,
      );
      return got.length === 1;
    });
    await started;
    return free;
  };

  it("a token request waits for the budget without the wallet's row", async () => {
    for (const t of [a, b]) {
      const id = await pay(t, 10n);
      await approve(t, id);
      expect(await between(t, () => token(t, id))).toBe(true);
    }
  });

  it("an approval that goes through does too", async () => {
    for (const t of [a, b]) {
      const id = await pay(t, 10n);
      expect(await between(t, () => approve(t, id))).toBe(true);
    }
  });

  it("an approval that finds the limit changed does too, and gives both holds back", async () => {
    for (const t of [a, b]) {
      const id = await pay(t, 10n);
      await limit(t, { maxPerPayment: 5n });
      expect(await between(t, () => approve(t, id))).toBe(true);
      const [r] = await queryRows<{ s: string; c: string }>(
        pgx.admin,
        sql`select a.authorization_status as s, cr.status as c
        from actions a join model_operations o on o.action_id = a.id join cost_reservations cr on cr.operation_id = o.id
        where a.id = ${id}::uuid`,
      );
      expect(r).toEqual({ s: "INVALIDATED", c: "RELEASED" });
      await limit(t);
    }
  });

  it("whole payments of one wallet at the same time all go through", async () => {
    const flow = async (t: DelegatedTenant) => {
      const id = await pay(t, 1n);
      await approve(t, id);
      return "tokenId" in (await token(t, id));
    };
    const done = await Promise.allSettled(
      [...Array(30).keys()].map((i) => flow(i % 5 === 0 ? b : a)),
    );
    expect(done.filter((r) => r.status === "rejected" || !r.value)).toEqual([]);
  });
});
