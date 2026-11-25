// REAL POSTGRES: verification_results (migration 0015) under role levyrail_app. Two tenants.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, verificationResults, withOrg } from "../src/index.js";
import { T0, type Tenant, action, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres } from "./pg.js";

describePg("verification_results (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant>;
  const act = {} as Record<"A" | "B", { id: string }>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 2, org));
      act[k] = await withOrg(app, org, async (tx) =>
        action(tx, ten[k], await workflow(tx, ten[k], "w"), "a"),
      );
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const row = (k: "A" | "B", over: Record<string, unknown> = {}) => ({
    orgId: ten[k].org,
    actionId: act[k].id,
    check: "rest_readback",
    result: "pass",
    evidence: { status: "publish" },
    checkedAt: T0,
    ...over,
  });

  it("each tenant sees only its rows; another tenant's action cannot be referenced", async () => {
    for (const k of ["A", "B"] as const)
      await withOrg(app, ten[k].org, (tx) => tx.insert(verificationResults).values(row(k)));
    for (const k of ["A", "B"] as const) {
      const rows = await withOrg(app, ten[k].org, (tx) => tx.select().from(verificationResults));
      expect(rows.map((r) => r.orgId)).toEqual([ten[k].org]);
    }
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(verificationResults).values(row("A", { actionId: act.B.id })),
      ),
      /.+/,
    );
  });

  it("append-only, and a passing public check must say its address class", async () => {
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx
          .update(verificationResults)
          .set({ result: "fail" })
          .where(eq(verificationResults.orgId, ten.A.org)),
      ),
      /.+/,
    );
    await expectDbError(
      withOrg(app, ten.A.org, (tx) => tx.execute(sql`delete from verification_results`)),
      /.+/,
    );
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(verificationResults).values(row("A", { check: "public_url" })),
      ),
      /verification_results_public_pass_has_address/,
    );
  });
});
