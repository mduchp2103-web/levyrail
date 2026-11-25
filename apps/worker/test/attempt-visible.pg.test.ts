// REAL POSTGRES: T1 commits the attempt before the writer is called (ADR-001c §2). Role
// levyrail_app for the worker, the admin connection as "another connection". Two tenants.
import { decideApproval, openWorkflow, proposeAction, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runDispatch } from "../src/index.js";
import { T0, type Tenant, tenant } from "../../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { claimJobs } from "@levyrail/db";
import { MemoryCms } from "./cms.js";

describePg("worker phases (real Postgres)", () => {
  let pgx: FreshPostgres;
  const ten = {} as Record<"A" | "B", Tenant>;
  const cms = new MemoryCms();

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(pgx.app, org, (tx) => tenant(tx, k, 2, org));
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("another connection sees the attempt before the writer is called", async () => {
    for (const t of [ten.A, ten.B])
      await withOrg(pgx.app, t.org, async (tx) => {
        const w = await openWorkflow(
          tx,
          { orgId: t.org, agentId: t.agent },
          { idempotencyKey: "k", siteId: t.site },
          T0,
        );
        const p = await proposeAction(
          tx,
          cms,
          { orgId: t.org, agentId: t.agent },
          {
            idempotencyKey: "k",
            workflowId: w.workflowId,
            title: "T",
            content: "B",
            expiresAt: new Date(T0.getTime() + 3_600_000),
          },
          T0,
        );
        await decideApproval(
          tx,
          { orgId: t.org, userId: t.user },
          p.actionId,
          { decision: "approve", snapshotHash: p.snapshotHash },
          T0,
        );
      });
    const seen: number[] = [];
    const claimed = await claimJobs(pgx.app, T0, 60, 10);
    expect(claimed).toHaveLength(2);
    for (const job of claimed) {
      const r = await runDispatch(
        {
          db: pgx.app,
          reader: cms,
          writer: cms,
          now: () => T0,
          beforeWrite: async (j) => {
            const rows = await queryRows<{ n: number }>(
              pgx.admin,
              sql`select count(*)::int as n from publish_attempts where action_id = ${j.actionId}`,
            );
            seen.push(rows[0]?.n ?? 0);
          },
        },
        job,
      );
      expect(r).toBe("published");
    }
    expect(seen).toEqual([1, 1]);
    expect(cms.writes).toBe(2);
  });
});
