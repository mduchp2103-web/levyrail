// REAL POSTGRES: what the reserve step (0113) counts as held once a hold is past its time (F13-7). An
// operation that may have cost money (PENDING) keeps its whole hold until it is settled, so the next
// reservation is refused when it does not fit beside it; a hold that never started (RESERVED) gives
// its room back at its time. Each case has two orgs of its own, each with its budget.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { budgets, withOrg } from "../src/index.js";
import { tenant } from "./action-fixtures.js";
import { type SpentTenant, spentKit } from "./budget-spent-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const LIMIT = 10_000n;
type K = "A" | "B" | "C" | "D";

describePg("a hold past its time and the next reservation (0113, real Postgres)", () => {
  let pgx: FreshPostgres;
  const ten = {} as Record<K, SpentTenant>;
  const { hold, pending } = spentKit(() => pgx, ten);

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B", "C", "D"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(pgx.app, org, (tx) => tenant(tx, k, 1, org));
      const [b] = await pgx.admin
        .insert(budgets)
        .values({ orgId: org, currency: "USD", limitMicros: LIMIT })
        .returning();
      ten[k] = { ...t, budget: b?.id ?? "" };
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** Moves a whole hold two hours back, so its end (one hour) is past, as the wall clock would. */
  const past = async (op: string) => {
    const moved = await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      return queryRows<{ over: boolean }>(
        tx,
        sql`update cost_reservations set created_at = created_at - interval '2 hours', expires_at = expires_at - interval '2 hours'
             where operation_id = ${op}::uuid returning expires_at < clock_timestamp() as over`,
      );
    });
    expect(moved).toEqual([{ over: true }]);
  };
  const refused = (k: K, cap: bigint) => expectDbError(hold(k, cap), /budget_exceeded/);

  it("PENDING keeps its whole hold, to the micro-unit; the other org has its own room", async () => {
    await past(await pending("A", 6_000n));
    await refused("A", 4_001n);
    await hold("A", 4_000n);
    await refused("A", 1n);
    await hold("B", LIMIT);
  });

  it("RESERVED gives its room back, and no more than that", async () => {
    const op = await hold("C", 6_000n);
    await refused("C", 4_001n);
    await past(op);
    await refused("C", LIMIT + 1n);
    await hold("C", LIMIT);
    await refused("C", 1n);
    await hold("D", LIMIT);
  });
});
