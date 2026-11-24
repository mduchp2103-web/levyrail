// REAL POSTGRES group: LEV-002a tables under role levyrail_app (migration 0013).
import { count, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import * as t from "../src/index.js";
import { type Db, jobs, withOrg } from "../src/index.js";
import { T0, type Tenant, action, move, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const TABLES = {
  action_agents: t.actionAgents,
  users: t.users,
  cms_sites: t.cmsSites,
  cms_drafts: t.cmsDrafts,
  workflows: t.workflows,
  actions: t.actions,
  action_events: t.actionEvents,
  jobs: t.jobs,
};

describePg("action control tables (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten: Record<"A" | "B", Tenant> = {} as Record<"A" | "B", Tenant>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 3, org));
      await withOrg(app, org, async (tx) => {
        const a = await action(tx, ten[k], await workflow(tx, ten[k], "w"), "a");
        await move(tx, org, a.id, "authorization", "PENDING", "AUTHORIZED");
        await tx
          .insert(jobs)
          .values({ orgId: org, kind: "dispatch", actionId: a.id, runAfter: T0 });
      });
    }
  });

  afterAll(async () => {
    await pgx.close();
  });

  it("each tenant sees only its own rows", async () => {
    for (const k of ["A", "B"] as const) {
      const seen = await withOrg(app, ten[k].org, async (tx) => {
        const out: Record<string, number> = {};
        for (const [name, table] of Object.entries(TABLES)) {
          const [row] = await tx.select({ n: count() }).from(table);
          out[name] = row?.n ?? -1;
        }
        return out;
      });
      expect(seen).toEqual({
        action_agents: 1,
        users: 1,
        cms_sites: 1,
        cms_drafts: 3,
        workflows: 1,
        actions: 1,
        action_events: 1,
        jobs: 1,
      });
    }
  });

  it("the app role cannot change actions, jobs or drafts directly", async () => {
    for (const stmt of [
      "update actions set authorization_status = 'CANCELLED'",
      "update jobs set status = 'done'",
      "update cms_drafts set post_id = '1'",
      "delete from action_events",
    ])
      await expectDbError(
        withOrg(app, ten.A.org, (tx) => tx.execute(sql.raw(stmt))),
        /permission denied/,
      );
  });

  it("tenant A cannot reference tenant B's rows", async () => {
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(t.jobs).values({
          orgId: ten.A.org,
          kind: "verify",
          actionId: ten.B.drafts[0] ?? "",
          runAfter: T0,
        }),
      ),
      /violates foreign key|cross-tenant/,
    );
  });

  it("concurrent workers claim each job once", async () => {
    const claims = await Promise.all(
      [1, 2, 3, 4].map(() =>
        queryRows<{ job_id: string }>(
          app,
          sql`select job_id from claim_jobs(10, ${T0.toISOString()}::timestamptz, 60)`,
        ),
      ),
    );
    const ids = claims.flat().map((r) => r.job_id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });
});
