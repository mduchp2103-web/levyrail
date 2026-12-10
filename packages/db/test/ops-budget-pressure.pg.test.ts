// REAL POSTGRES: migration 0096 (issue #745 item 3). `ops_snapshot().budgets_over_80pct` counts a
// budget by what `GET /v1/budget` shows its customer: the exact spent of the current UTC month
// (the reserve step's rule) plus what is held, not every metered hold at its cap for ever.
// Every case makes its own tenants (each with its own site, agent, user and USD budget) and
// reads the count as a difference: the snapshot is one row over the whole database.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, apiKeys, costEntries, readBudget, withOrg } from "../src/index.js";
import { hex } from "./action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const LIMIT = 1_000_000n;

describePg("ops_snapshot: budgets over 80 % (0096, real Postgres)", () => {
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

  const tenants = async (count: number): Promise<DelegatedTenant[]> => {
    const out: DelegatedTenant[] = [];
    for (let i = 0; i < count; i++) out.push(await delegatedTenant(pgx, `Bp${String(++n)}`, LIMIT));
    return out;
  };
  const over = async () =>
    (
      await queryRows<{ over: number }>(
        pgx.admin,
        sql`select budgets_over_80pct as over from ops_snapshot()`,
      )
    )[0]?.over ?? -1;
  /** A delegated action that held `cap` and was reported as having cost `cost`. */
  const metered = async (t: DelegatedTenant, cap: bigint, cost: bigint) => {
    const s = await startDelegated(app, t, t.keys[0], { cap });
    await reportDelegated(app, s, "succeeded", {
      state: "reported",
      items: [
        { provider: "openai", providerRequestId: `req-${String(++n)}`, amountMicros: `${cost}` },
      ],
    });
    return s;
  };
  const hold = (t: DelegatedTenant, cap: bigint) =>
    startDelegated(app, t, t.keys[1], { cap, token: false });
  const adjust = (t: DelegatedTenant, op: string, num: bigint, den: bigint) =>
    pgx.admin.insert(costEntries).values({
      orgId: t.org,
      operationId: op,
      kind: "adjustment",
      amountNum: num,
      amountDen: den,
      currency: "USD",
      sourceRef: `fixture:${String(++n)}`,
      occurredAt: new Date(),
    });
  /** What the customer's own reading says: is spent + held at 80 % of the limit or more? */
  const customerSaysOver = async (t: DelegatedTenant) => {
    const r = await withOrg(app, t.org, (tx) => readBudget(tx));
    if (typeof r === "string") throw new Error(r);
    return (r.spentMicros + r.heldMicros) * 10n >= r.limitMicros * 8n;
  };

  it("a metered action counts what it cost, not the cap it held", async () => {
    const [a, b] = await tenants(2);
    if (a === undefined || b === undefined) throw new Error("no tenants");
    const base = await over();
    // A held 90 % and it cost 10 %. B held 90 % and it cost 80 %.
    await metered(a, 900_000n, 100_000n);
    await metered(b, 900_000n, 800_000n);
    expect((await over()) - base).toBe(1);
    expect([await customerSaysOver(a), await customerSaysOver(b)]).toEqual([false, true]);
    // A's spent 10 % + a live hold of 70 % - 1 micro: under. One more micro held: exactly 80 %.
    await hold(a, 699_999n);
    expect((await over()) - base).toBe(1);
    await hold(a, 1n);
    expect((await over()) - base).toBe(2);
    expect(await customerSaysOver(a)).toBe(true);
  });

  it("last month's spend is not this month's pressure", async () => {
    const [a, b] = await tenants(2);
    if (a === undefined || b === undefined) throw new Error("no tenants");
    const base = await over();
    await metered(a, 900_000n, 900_000n);
    await metered(b, 900_000n, 900_000n);
    expect((await over()) - base).toBe(2);
    // The owner moves A's entry to the last day of the previous UTC month (triggers off: the
    // table refuses it otherwise). B's stays.
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`
        update cost_entries
           set occurred_at = (date_trunc('month', now() at time zone 'UTC') at time zone 'UTC')
                             - interval '1 day'
         where org_id = ${a.org}`);
    });
    expect((await over()) - base).toBe(1);
    expect([await customerSaysOver(a), await customerSaysOver(b)]).toEqual([false, true]);
  });

  it("fractions are summed exactly, and a net credit buys no room: spent is at least 0", async () => {
    const [a, b] = await tenants(2);
    if (a === undefined || b === undefined) throw new Error("no tenants");
    const base = await over();
    const s = await metered(a, 800_000n, 799_999n);
    await metered(b, 800_000n, 1n);
    // 799 999 + 1/3 + 1/3: still under 800 000. The third third makes exactly 80 %.
    await adjust(a, s.op, 1n, 3n);
    await adjust(a, s.op, 1n, 3n);
    expect((await over()) - base).toBe(0);
    await adjust(a, s.op, 1n, 3n);
    expect((await over()) - base).toBe(1);
    // C's action cost 7 times its hold: the overage note (60 %) annotates the metered entry
    // (70 %), it is not spent a second time. 70 % is under.
    const [c] = await tenants(1);
    if (c === undefined) throw new Error("no tenant");
    await metered(c, 100_000n, 700_000n);
    expect((await over()) - base).toBe(1);
    expect(await customerSaysOver(c)).toBe(false);
    // A credit larger than the month's spend: spent is 0, not negative ...
    await adjust(a, s.op, -900_000n, 1n);
    expect((await over()) - base).toBe(0);
    // ... so a hold of 80 % stands at 80 %, in both tenants alike.
    await hold(a, 800_000n);
    expect((await over()) - base).toBe(1);
    await hold(b, 799_998n);
    expect((await over()) - base).toBe(1);
    await hold(b, 1n);
    expect((await over()) - base).toBe(2);
  });

  it("a sandbox budget held to its limit is not counted (C4 on #1175)", async () => {
    const [a, b] = await tenants(2);
    if (a === undefined || b === undefined) throw new Error("no tenants");
    const base = await over();
    for (const t of [a, b]) {
      const tag = `bp${String(++n).padStart(6, "0")}`;
      const [k] = await pgx.admin
        .insert(apiKeys)
        .values({
          orgId: t.org,
          prefix: `lr_test_${tag}`,
          secretHash: hex(tag),
          scopes: ["actions:write"],
          agentId: t.agent,
          sandbox: true,
        })
        .returning({ id: apiKeys.id });
      const [box] = await withOrg(app, t.org, (tx) =>
        queryRows<{ id: string }>(
          tx,
          sql`select ensure_sandbox_budget('USD', 10000::numeric) as id`,
        ),
      );
      // The whole sandbox limit is held.
      await startDelegated(app, { ...t, budget: box?.id ?? "" }, k?.id ?? "", {
        cap: 10_000n,
        sandbox: true,
        token: false,
      });
    }
    expect((await over()) - base).toBe(0);
    // The real budget of the same org still counts.
    await hold(a, 800_000n);
    expect((await over()) - base).toBe(1);
  });

  it("the helper is not for the application role", async () => {
    const [a] = await tenants(1);
    if (a === undefined) throw new Error("no tenant");
    await expectDbError(
      withOrg(app, a.org, (tx) =>
        tx.execute(sql`select * from budget_month_spent(${a.budget}::uuid, now())`),
      ),
      /permission denied for function budget_month_spent/,
    );
  });
});
