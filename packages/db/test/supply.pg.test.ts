// REAL POSTGRES group: supply-side tables under role levyrail_app (brief 11, PR C).
import { count, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import * as t from "../src/index.js";
import { type Db, allocations, withOrg } from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres } from "./pg.js";
import {
  SUPPLY_TABLES,
  allocationRow,
  payment,
  seedSupplyGraph,
  supply,
} from "./supply-fixtures.js";

const TABLES = {
  supplies: t.supplies,
  supply_events: t.supplyEvents,
  allocations: t.allocations,
  settlements: t.settlements,
  payouts: t.payouts,
  payout_items: t.payoutItems,
};

describePg("supply, allocation, settlement, payout (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ids = { A: "", B: "" };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    ids.A = await createOrg(pgx.admin, "A");
    ids.B = await createOrg(pgx.admin, "B");
    // Written through the app role, so row-level security checks every insert.
    for (const k of ["A", "B"] as const)
      await withOrg(app, ids[k], (tx) => seedSupplyGraph(tx, ids[k], k));
  });

  afterAll(async () => {
    await pgx.close();
  });

  it("each org sees only its own rows", async () => {
    for (const k of ["A", "B"] as const) {
      const seen = await withOrg(app, ids[k], async (tx) => {
        const out: Record<string, number> = {};
        for (const [name, table] of Object.entries(TABLES)) {
          const [row] = await tx.select({ n: count() }).from(table);
          out[name] = row?.n ?? -1;
        }
        return out;
      });
      expect(seen).toEqual(Object.fromEntries(Object.keys(TABLES).map((n) => [n, 1])));
    }
  });

  it("the app role may only INSERT and SELECT", async () => {
    for (const name of SUPPLY_TABLES)
      for (const stmt of [`update ${name} set id = id`, `delete from ${name}`, `truncate ${name}`])
        await expectDbError(
          withOrg(app, ids.A, (tx) => tx.execute(sql.raw(stmt))),
          /permission denied/,
        );
  });

  it("cannot allocate org A's supply to org B's payment", async () => {
    const sA = await withOrg(app, ids.A, (tx) => supply(tx, ids.A, "sA-x", 100n));
    const pB = await withOrg(app, ids.B, (tx) => payment(tx, ids.B, "pB-x", 100n));
    await expectDbError(
      withOrg(app, ids.B, (tx) =>
        tx.insert(allocations).values(allocationRow(ids.B, pB, sA, 100n)),
      ),
      /cross-tenant reference: supply_id/,
    );
  });

  it("two connections allocating at once cannot both exceed the payment", async () => {
    const p = await withOrg(app, ids.A, (tx) => payment(tx, ids.A, "race", 1000n));
    const s1 = await withOrg(app, ids.A, (tx) => supply(tx, ids.A, "race-1", 1000n));
    const s2 = await withOrg(app, ids.A, (tx) => supply(tx, ids.A, "race-2", 1000n));
    const results = await Promise.allSettled(
      [s1, s2].map((s) =>
        withOrg(app, ids.A, async (tx) => {
          await tx.insert(allocations).values(allocationRow(ids.A, p, s, 700n));
          await tx.execute(sql`select pg_sleep(0.2)`);
        }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const total = await withOrg(app, ids.A, async (tx) =>
      (await tx.select().from(allocations))
        .filter((a) => a.transactionId === p)
        .reduce((n, a) => n + a.amountMinor, 0n),
    );
    expect(total).toBe(700n);
  });
});
