// REAL POSTGRES, F16-61 (ADR-010, the lock order of an erasure): a save of a wallet limit passes the
// erasure gate before it locks the wallet, and so does the token of a payment. Before, it locked the
// wallet first; an erasure under way holds the gate and wants the wallets, so the two ended each other.
import { createRegistry } from "@levyrail/actions-core";
import { x402PaymentAdapter } from "@levyrail/x402-payment";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  actions,
  decideApproval,
  issueExecutionTokenChecked,
  proposeGenericAction,
  putWalletLimit,
  withOrg,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const [BASE, USDC] = ["eip155:8453", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"];
const [W1, W2] = [`0x${"1".repeat(40)}`, `0x${"2".repeat(40)}`];
/** The SQLSTATE of a failure, wherever drizzle wrapped it. */
const codeOf = (e: unknown): string => {
  let code = "no code";
  for (let x: unknown = e; x instanceof Error; x = x.cause)
    code = (x as { code?: string }).code ?? code;
  return code;
};

describePg("a wallet limit saved while its account is erased (real Postgres)", () => {
  let pgx: FreshPostgres;
  let [a, b] = [] as unknown as [DelegatedTenant, DelegatedTenant];
  /** A tenant with one person: a second one would share the account, and the erasure refuses that. */
  const owned = async (name: string): Promise<DelegatedTenant> => {
    const t = await delegatedTenant(pgx, name, 1_000_000n);
    const [u] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`with own as (select id from users where id = ${t.user}::uuid and person_id is not null),
               p as (insert into people (id, email)
                     select gen_random_uuid(), ${`${t.user}@example.com`} where not exists (select 1 from own)
                     returning id),
               n as (insert into users (id, org_id, display_name, person_id)
                     select gen_random_uuid(), ${t.org}::uuid, 'Approver', p.id from p returning id)
          select id from own union all select id from n`,
    );
    return { ...t, user: u?.id ?? t.user };
  };
  const save = (t: DelegatedTenant, wallet: string, perDay: bigint, ifVersion: number | null) =>
    putWalletLimit(
      pgx.app,
      t.org,
      t.user,
      {
        network: BASE,
        asset: USDC,
        wallet,
        maxPerPayment: 100n,
        maxPerDay: perDay,
        maxPerMonth: 100_000n,
        allowedRecipients: null,
      },
      ifVersion,
    );
  const limits = (t: DelegatedTenant) =>
    queryRows<{ wallet: string; day: string }>(pgx.admin, sql`select wallet, max_per_day::text as day from wallet_limits where org_id = ${t.org}::uuid order by wallet`); // prettier-ignore
  /** Until `n` sessions of this database wait for a lock. */
  const waiting = (n: number) =>
    expect.poll(async () => (await queryRows<{ n: number }>(pgx.admin, sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`))[0]?.n, { timeout: 10_000 }).toBeGreaterThanOrEqual(n); // prettier-ignore

  beforeAll(async () => {
    pgx = await freshPostgres();
    a = await owned("GateA");
    b = await owned("GateB");
    for (const t of [a, b]) await save(t, W1, 1_000n, null);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("waits at the gate without holding the wallet; another organisation is not held", async () => {
    const x = await pgx.adminPool.connect();
    try {
      await x.query("begin");
      await x.query("select 1 from erasure_gates where org_id = $1 for update", [a.org]);
      const late = save(a, W1, 2_000n, 1);
      await waiting(1);
      const free = pgx.adminPool.query("select 1 from wallet_limits where org_id = $1 for update nowait", [a.org]); // prettier-ignore
      await expect(free).resolves.toMatchObject({ rowCount: 1 });
      expect((await save(b, W1, 2_000n, 1)).limit.version).toBe(2);
      await x.query("rollback");
      expect((await late).limit.version).toBe(2);
    } finally {
      await x.query("rollback");
      x.release();
    }
  });

  // The token of a payment locks the wallet too: it passes the gate first, or the three end each other.
  it("a token, a save and an erasure that will be refused all go through, one after another", async () => {
    const now = new Date();
    const HOUR = 3_600_000;
    const { actionId } = await withOrg(pgx.app, b.org, (tx) =>
      proposeGenericAction(tx, { orgId: b.org, agentId: b.agent }, {
        idempotencyKey: "gate-pay",
        type: "x402.payment",
        payload: { wallet: W1, network: BASE, asset: USDC, pay_to: W2, amount: "50", resource: "https://api.example.com/v1/report" }, // prettier-ignore
        estimate: { amount_micros: "10", currency: "USD" },
        expiresAt: new Date(now.getTime() + HOUR),
        maxExpiresAt: new Date(now.getTime() + 24 * HOUR),
        registry: createRegistry([x402PaymentAdapter]),
        refuseUnderKillSwitch: true,
        apiKeyId: b.keys[0],
      }, now)); // prettier-ignore
    await withOrg(pgx.app, b.org, async (tx) => {
      const [r] = await tx.select({ h: actions.snapshotHash }).from(actions).where(sql`${actions.id} = ${actionId}`); // prettier-ignore
      await decideApproval(tx, { orgId: b.org, userId: b.user }, actionId, { decision: "approve", snapshotHash: r?.h ?? "" }, new Date()); // prettier-ignore
    });
    const [p] = await queryRows<{ id: string }>(pgx.admin, sql`select person_id as id from users where id = ${b.user}::uuid`); // prettier-ignore
    const x = await pgx.adminPool.connect();
    let done: PromiseSettledResult<unknown>[];
    try {
      // the token waits at its cost reservation, with the wallet locked
      await x.query("begin");
      await x.query("select 1 from cost_reservations where org_id = $1 for update", [b.org]);
      const token = issueExecutionTokenChecked(pgx.app, b.org, {
        actionId,
        tokenId: crypto.randomUUID(),
        apiKeyId: b.keys[0],
        kid: "k1",
        tokenHash: hex("gate-token"),
        expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
        idempotencyKey: "gate-issue",
      }, new Date()); // prettier-ignore
      await waiting(1);
      const late = save(b, W1, 2_000n, 2);
      await waiting(2);
      // the account is not locked, so this one is refused, after it has taken the gate
      const erase = pgx.adminPool.query("select erase_account($1::uuid, 'operator one', 'request', true)", [p?.id]); // prettier-ignore
      await waiting(3);
      const all = Promise.allSettled([token, late, erase]);
      await x.query("rollback");
      done = await all;
    } finally {
      await x.query("rollback");
      x.release();
    }
    const [token, late, erase] = done;
    expect(token).toMatchObject({ status: "fulfilled", value: { tokenId: expect.any(String) as string } }); // prettier-ignore
    expect(late).toMatchObject({ status: "fulfilled", value: { limit: { version: 3 } } });
    expect(erase?.status === "rejected" ? String(erase.reason) : "done").toMatch(
      /account_not_locked/,
    );
  });

  it("an erasure under way ends, and the save is refused as erased, not as a deadlock", async () => {
    const [p] = await queryRows<{ id: string }>(pgx.admin, sql`select person_id as id from users where id = ${a.user}::uuid`); // prettier-ignore
    await pgx.adminPool.query("select lock_account($1::uuid, 'operator one', 'erasure request')", [a.org]); // prettier-ignore
    const x = await pgx.adminPool.connect();
    let done: PromiseSettledResult<unknown>[];
    try {
      // the erasure holds the gate and stops at the keys, before it comes to the wallets
      await x.query("begin");
      await x.query("select 1 from api_keys where org_id = $1 for update", [a.org]);
      const erase = pgx.adminPool.query("select erase_account($1::uuid, 'operator one', 'request', false)", [p?.id]); // prettier-ignore
      await waiting(1);
      const saves = [save(a, W1, 3_000n, 2), save(a, W2, 3_000n, null)];
      const all = Promise.allSettled([erase, ...saves]);
      await waiting(3);
      await x.query("rollback");
      done = await all;
    } finally {
      await x.query("rollback");
      x.release();
    }
    expect(done.map((r) => (r.status === "rejected" ? codeOf(r.reason) : "done"))).toEqual([
      "done",
      "LRE01",
      "LRE01",
    ]);
    // nothing of the two saves is there; the other organisation is as it was
    expect((await limits(a)).map((l) => l.day)).not.toContain("3000");
    expect(await limits(a)).toHaveLength(1);
    expect(await limits(b)).toEqual([{ wallet: W1, day: "2000" }]);
  });
});
