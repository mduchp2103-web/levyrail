// REAL POSTGRES, F13-5 (ADR-019a §3a.7): on Base mainnet the lower of the org's own limit and the
// network's ceiling applies, 1 USDC per payment and 5 USDC per wallet and UTC day, at the proposal
// and again at the approval and the token. A test network has no ceiling.
import { createRegistry } from "@levyrail/actions-core";
import { x402PaymentAdapter } from "@levyrail/x402-payment";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  WalletRefused,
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

const [BASE, USDC] = ["eip155:8453", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"];
const [SEPOLIA, TEST_USDC] = ["eip155:84532", "0x036cbd53842c5426634e7929541ec2318f3dcf7e"];
const wallet = (n: number) => `0x${String(n).repeat(40)}`;
const SHOP = wallet(9);
const HOUR = 3_600_000;
type Limit = bigint | null;

describePg("the ceiling of a mainnet network (real Postgres)", () => {
  let pgx: FreshPostgres;
  let [a, b] = [] as unknown as [DelegatedTenant, DelegatedTenant];
  let n = 0;
  const limit = (t: DelegatedTenant, w: string, per: Limit, day: Limit, network = BASE) =>
    setWalletLimit(pgx.app, t.org, t.user, {
      network,
      asset: network === BASE ? USDC : TEST_USDC,
      wallet: w,
      maxPerPayment: per,
      maxPerDay: day,
      maxPerMonth: null,
      allowedRecipients: null,
    });
  const pay = async (t: DelegatedTenant, w: string, amount: bigint, network = BASE) => {
    const now = new Date();
    const { actionId } = await withOrg(pgx.app, t.org, (tx) =>
      proposeGenericAction(tx, { orgId: t.org, agentId: t.agent }, {
        idempotencyKey: `ceiling-${String(++n)}`,
        type: "x402.payment",
        payload: { wallet: w, network, asset: network === BASE ? USDC : TEST_USDC, pay_to: SHOP, amount: amount.toString(), resource: "https://api.example.com/v1/report" }, // prettier-ignore
        estimate: { amount_micros: "0", currency: "USD" },
        expiresAt: new Date(now.getTime() + HOUR),
        maxExpiresAt: new Date(now.getTime() + 24 * HOUR),
        registry: createRegistry([x402PaymentAdapter]),
        refuseUnderKillSwitch: true,
        apiKeyId: t.keys[0],
      }, now)); // prettier-ignore
    return actionId;
  };
  const refusal = async (p: Promise<unknown>) => {
    const e = await p.then(() => "taken", (x: unknown) => x); // prettier-ignore
    if (!(e instanceof WalletRefused)) throw new Error(`not refused: ${String(e)}`);
    return e;
  };
  const snapshot = async (id: string) =>
    (await queryRows<{ s: Record<string, string | null> }>(pgx.admin, sql`select limit_snapshot as s from wallet_spend where action_id = ${id}::uuid`))[0]?.s; // prettier-ignore
  const approve = (t: DelegatedTenant, id: string) =>
    withOrg(pgx.app, t.org, async (tx) => {
      const [r] = await tx.select({ h: actions.snapshotHash }).from(actions).where(sql`${actions.id} = ${id}`); // prettier-ignore
      return decideApproval(tx, { orgId: t.org, userId: t.user }, id, { decision: "approve", snapshotHash: r?.h ?? "" }, new Date()); // prettier-ignore
    });
  const token = (t: DelegatedTenant, id: string) =>
    issueExecutionTokenChecked(pgx.app, t.org, {
      actionId: id,
      tokenId: crypto.randomUUID(),
      apiKeyId: t.keys[0],
      kid: "k1",
      tokenHash: hex(`ceiling-${id}`),
      expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
      idempotencyKey: `ceiling-issue-${id}`,
    }, new Date()); // prettier-ignore
  /** The ceiling, as a later migration would set it. */
  const ceiling = (per: number, day: number) =>
    pgx.adminPool.query(`create or replace function wallet_network_ceiling(p_network text, out per_payment numeric, out per_day numeric)
      language sql immutable set search_path = pg_catalog, public, pg_temp as
      $$ select case when p_network = 'eip155:8453' then ${String(per)} end::numeric, case when p_network = 'eip155:8453' then ${String(day)} end::numeric $$`); // prettier-ignore

  beforeAll(async () => {
    pgx = await freshPostgres();
    a = await delegatedTenant(pgx, "CeilA", 1_000_000n);
    b = await delegatedTenant(pgx, "CeilB", 1_000_000n);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("one payment: 1 USDC is taken, one unit more is refused, with no limit of its own or a higher one", async () => {
    for (const [i, own] of ([null, 9_000_000n] as Limit[]).entries()) {
      const w = wallet(i + 1);
      await limit(a, w, own, null);
      const e = await refusal(pay(a, w, 1_000_001n));
      expect([e.code, e.limit]).toEqual(["wallet_limit_exceeded", "per_payment"]); // prettier-ignore
      expect(await snapshot(await pay(a, w, 1_000_000n))).toEqual({
        max_per_payment: "1000000",
        max_per_day: "5000000",
        max_per_month: null,
        left_today: "4000000",
        left_this_month: null,
        network_ceiling: "per_payment per_day",
      });
    }
  });

  it("one day: 5 USDC for each wallet of each organisation, and not one unit more", async () => {
    const w = wallet(3);
    for (const t of [a, b]) await limit(t, w, null, 50_000_000n);
    for (let i = 0; i < 5; i++) await pay(a, w, 1_000_000n);
    const e = await refusal(pay(a, w, 1n));
    expect([e.code, e.limit, e.held]).toEqual(["wallet_limit_exceeded", "per_day", 5_000_000n]); // prettier-ignore
    // the same address in another organisation, and another wallet of this one, count for themselves
    await expect(pay(b, w, 1_000_000n)).resolves.toEqual(expect.any(String));
    await limit(a, wallet(4), null, null);
    await expect(pay(a, wallet(4), 1_000_000n)).resolves.toEqual(expect.any(String));
  });

  it("payments at the same time cannot pass the day together", async () => {
    const w = wallet(5);
    await limit(b, w, null, null);
    const all = await Promise.allSettled(Array.from({ length: 8 }, () => pay(b, w, 1_000_000n)));
    expect(all.filter((r) => r.status === "fulfilled")).toHaveLength(5);
  });

  it("a lower limit of the organisation stays, and the snapshot does not name the network", async () => {
    const w = wallet(6);
    await limit(b, w, 500n, 700n);
    expect((await refusal(pay(b, w, 501n))).limit).toBe("per_payment");
    const s = await snapshot(await pay(b, w, 500n));
    expect(s).toMatchObject({ max_per_payment: "500", max_per_day: "700", left_today: "200" });
    expect(s).not.toHaveProperty("network_ceiling");
    expect((await refusal(pay(b, w, 201n))).limit).toBe("per_day");
    // one of the two is the network's
    await limit(b, wallet(7), 500n, null);
    expect(await snapshot(await pay(b, wallet(7), 500n))).toMatchObject({ max_per_day: "5000000", network_ceiling: "per_day" }); // prettier-ignore
  });

  it("a test network has no ceiling", async () => {
    await limit(a, wallet(1), null, null, SEPOLIA);
    const s = await snapshot(await pay(a, wallet(1), 50_000_000n, SEPOLIA));
    expect(s).toEqual({ max_per_payment: null, max_per_day: null, max_per_month: null, left_today: null, left_this_month: null }); // prettier-ignore
  });

  it("every network has the ceiling unless it is a listed test network, whatever its spelling", async () => {
    const of = async (network: string | null) =>
      (await queryRows<{ p: string | null; d: string | null }>(pgx.admin, sql`select per_payment::text as p, per_day::text as d from wallet_network_ceiling(${network}::text)`))[0]; // prettier-ignore
    for (const x of [
      BASE,
      "eip155:08453",
      "EIP155:8453",
      "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      "eip155:1",
      null,
    ])
      // prettier-ignore
      expect(await of(x), String(x)).toEqual({ p: "1000000", d: "5000000" });
    for (const x of [SEPOLIA, "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"])
      expect(await of(x), x).toEqual({ p: null, d: null });
  });

  it("a payment held under a higher ceiling is stopped at the approval and at the token", async () => {
    const w = wallet(8);
    await limit(a, w, null, null);
    let held: [string, string];
    await ceiling(3_000_000, 9_000_000);
    try {
      held = [await pay(a, w, 2_000_000n), await pay(a, w, 2_000_000n)];
      await approve(a, held[1]);
    } finally {
      await ceiling(1_000_000, 5_000_000);
    }
    const [open, approved] = held;
    // the approval is recorded and the payment invalidated in one transaction (ADR-009 §2.4a)
    await approve(a, open);
    const state = await queryRows<{ s: string }>(pgx.admin, sql`select authorization_status as s from actions where id = ${open}::uuid`); // prettier-ignore
    expect(state[0]?.s).toBe("INVALIDATED");
    expect(await token(a, approved)).toEqual({ refused: "wallet_limit_changed" });
  });
});
