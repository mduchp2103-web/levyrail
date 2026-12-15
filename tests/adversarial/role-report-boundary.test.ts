import { MonthlyReport } from "@levyrail/contracts/api";
import { budgets } from "@levyrail/db";
import { expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import { createOrg } from "../../packages/db/test/fixtures.js";
import { describePg, freshPostgres } from "../../packages/db/test/pg.js";
import { auditSessionSecret, personSession } from "./person-session-fixture.js";

describePg("monthly reports and client roles (ADR-017)", () => {
  it("allows all four session roles to see only their own client's monthly budget", async () => {
    const pg = await freshPostgres();
    try {
      const app = createApp({
        db: pg.app,
        apiKey: { pepper: "test-only-not-a-secret".repeat(3) },
        session: { sessionSecret: auditSessionSecret },
      });
      const month = new Date().toISOString().slice(0, 7);
      const parent = await createOrg(pg.admin, "Report account", "platform");
      const a = await createOrg(pg.admin, "Report A", "seller", parent);
      const b = await createOrg(pg.admin, "Report B", "seller", parent);
      for (const [org, limit] of [
        [a, 1100n],
        [b, 2200n],
      ] as const) {
        const [budget] = await pg.admin
          .insert(budgets)
          .values({ orgId: org, currency: "USD", limitMicros: limit })
          .returning();
        if (!budget) throw new Error("Missing budget fixture");
        for (const role of ["owner", "admin", "approver", "viewer"] as const) {
          const session = await personSession(pg, org);
          if (role !== "owner") {
            await pg.adminPool.query("update users set role = $1 where person_id = $2", [
              role,
              session.personId,
            ]);
          }
          const result = await app.request(`/v1/report?month=${month}`, {
            headers: session.headers,
          });
          expect(result.status).toBe(200);
          expect(MonthlyReport.parse(await result.json()).budget).toMatchObject({
            budget_id: budget.id,
            limit_micros: limit.toString(),
          });
        }
      }
    } finally {
      await pg.close();
    }
  });
});
