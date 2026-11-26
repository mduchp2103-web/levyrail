// REAL POSTGRES: migration 0017 (LEV-004b-1a2, ADR-004a §4) under role levyrail_app.
// Budgets are operator data: one per org, currency and period; the app only reads its own.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, budgets, cmsSites, withOrg } from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres } from "./pg.js";

describePg("budgets (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const org = {} as Record<"A" | "B", string>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      org[k] = await createOrg(pgx.admin, k);
      // Two sites per tenant (CLAUDE.md rule 16), though budgets are per org.
      for (const n of [1, 2])
        await pgx.admin.insert(cmsSites).values({
          orgId: org[k],
          kind: "wordpress",
          baseUrl: `https://${k.toLowerCase()}${String(n)}.example`,
          credentialRef: `WP_${k}_${String(n)}`,
        });
      await pgx.admin
        .insert(budgets)
        .values({ orgId: org[k], currency: "USD", limitMicros: k === "A" ? 10_000_000n : 5n });
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("NaN and Infinity are not money", async () => {
    for (const v of ["NaN", "Infinity"])
      await expectDbError(
        pgx.admin.execute(
          sql`insert into budgets (id, org_id, currency, limit_micros) values (gen_random_uuid(), ${org.B}, 'SEK', ${v}::numeric)`,
        ),
        /budgets_limit/,
      );
  });

  it("each tenant reads only its own budget; the app cannot create, change or unblock one", async () => {
    for (const k of ["A", "B"] as const) {
      const rows = await withOrg(app, org[k], (tx) => tx.select().from(budgets));
      expect(rows.map((r) => [r.orgId, r.limitMicros])).toEqual([
        [org[k], k === "A" ? 10_000_000n : 5n],
      ]);
    }
    await expectDbError(
      withOrg(app, org.A, (tx) =>
        tx.insert(budgets).values({ orgId: org.A, currency: "EUR", limitMicros: 1n }),
      ),
      /permission denied/,
    );
    await expectDbError(
      withOrg(app, org.A, (tx) =>
        tx.update(budgets).set({ limitMicros: 1n }).where(eq(budgets.orgId, org.A)),
      ),
      /permission denied/,
    );
    await expectDbError(
      withOrg(app, org.A, (tx) =>
        tx
          .update(budgets)
          .set({ blockedAt: null, blockedReason: null })
          .where(eq(budgets.orgId, org.B)),
      ),
      /permission denied/,
    );
  });

  it("budget constraints: one per org, currency and period; integer, non-negative; block has a reason", async () => {
    const add = (over: Record<string, unknown>) =>
      pgx.admin.insert(budgets).values({ orgId: org.B, currency: "EUR", limitMicros: 1n, ...over });
    await add({});
    await expectDbError(add({}), /budgets_org_currency_period_key/);
    await expectDbError(add({ currency: "PLN", limitMicros: -1n }), /budgets_limit_nonnegative/);
    await expectDbError(add({ currency: "pln" }), /budgets_currency_code/);
    await expectDbError(add({ currency: "CZK", period: "week" }), /budgets_period_known/);
    await expectDbError(add({ currency: "CHF", blockedAt: new Date() }), /budgets_block_reason/);
  });
});
