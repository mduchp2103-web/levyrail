// REAL POSTGRES group: LEV-002a tables under role levyrail_app (migration 0013).
import { count, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import * as t from "../src/index.js";
import { type Db, jobs, withOrg } from "../src/index.js";
import {
  T0,
  type Tenant,
  action,
  authorize,
  move,
  queue,
  tenant,
  workflow,
} from "./action-fixtures.js";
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
        await authorize(tx, ten[k], a);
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

  it("an AUTHORIZED event without an approval is refused at COMMIT, not before", async () => {
    const a = await withOrg(app, ten.A.org, async (tx) =>
      action(tx, ten.A, await workflow(tx, ten.A, "ev"), "ev"),
    );
    await expectDbError(
      withOrg(app, ten.A.org, async (tx) => {
        await move(tx, ten.A.org, a.id, "authorization", "PENDING", "AUTHORIZED");
        // The statement itself passed; the deferred check fires at commit.
      }),
      /AUTHORIZED without an approve decision/,
    );
    const [row] = await withOrg(app, ten.A.org, (tx) =>
      tx
        .select()
        .from(t.actions)
        .where(sql`${t.actions.id} = ${a.id}`),
    );
    expect(row?.authorizationStatus).toBe("PENDING");
  });

  it("a worker with a stale token can do nothing after its dispatch was handed out again", async () => {
    const a = await withOrg(app, ten.B.org, async (tx) =>
      action(tx, ten.B, await workflow(tx, ten.B, "fence"), "fence"),
    );
    await withOrg(app, ten.B.org, async (tx) => {
      await authorize(tx, ten.B, a);
      await queue(tx, ten.B, a);
    });
    const at = (s: number) => new Date(T0.getTime() + 3_600_000 + s * 1000).toISOString();
    const claim = (s: number) =>
      queryRows<{ job_id: string; claim_token: string; action_id: string }>(
        app,
        sql`select job_id, claim_token, action_id from claim_jobs(50, ${at(s)}::timestamptz, 60)`,
      );
    const old = (await claim(0)).find((j) => j.action_id === a.id);
    const fresh = (await claim(61)).find((j) => j.action_id === a.id);
    expect(fresh?.job_id).toBe(old?.job_id);
    // Old token: cannot assert the claim, cannot finish the job.
    await expectDbError(
      withOrg(app, ten.B.org, (tx) =>
        tx.execute(
          sql`select assert_job_claim(${old?.job_id ?? ""}::uuid, ${old?.claim_token ?? ""}::uuid, 'dispatch', ${a.id}::uuid, ${ten.B.org}::uuid, ${at(62)}::timestamptz)`,
        ),
      ),
      /not a live dispatch claim/,
    );
    const finished = await withOrg(app, ten.B.org, (tx) =>
      queryRows<{ ok: boolean }>(
        tx,
        sql`select finish_job(${old?.job_id ?? ""}::uuid, 'done', ${old?.claim_token ?? ""}::uuid) as ok`,
      ),
    );
    expect(finished[0]?.ok).toBe(false);
    // New token works.
    await withOrg(app, ten.B.org, (tx) =>
      tx.execute(
        sql`select assert_job_claim(${fresh?.job_id ?? ""}::uuid, ${fresh?.claim_token ?? ""}::uuid, 'dispatch', ${a.id}::uuid, ${ten.B.org}::uuid, ${at(62)}::timestamptz)`,
      ),
    );
  });
  it("a committed QUEUED action cannot lose its only dispatch job in a later transaction", async () => {
    // Codex, #58 at 9c9b411: approve and commit, claim, then finish_job(cancelled) alone.
    const a = await withOrg(app, ten.A.org, async (tx) =>
      action(tx, ten.A, await workflow(tx, ten.A, "lose"), "lose"),
    );
    await withOrg(app, ten.A.org, async (tx) => {
      await authorize(tx, ten.A, a);
      await queue(tx, ten.A, a);
    });
    const at = new Date(T0.getTime() + 7_200_000).toISOString();
    const claimed = (
      await queryRows<{ job_id: string; claim_token: string; action_id: string }>(
        app,
        sql`select job_id, claim_token, action_id from claim_jobs(50, ${at}::timestamptz, 60)`,
      )
    ).find((j) => j.action_id === a.id);
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.execute(
          sql`select finish_job(${claimed?.job_id ?? ""}::uuid, 'cancelled', ${claimed?.claim_token ?? ""}::uuid)`,
        ),
      ),
      /QUEUED without a runnable dispatch job/,
    );
    const [job] = await withOrg(app, ten.A.org, (tx) =>
      tx
        .select()
        .from(jobs)
        .where(sql`${jobs.id} = ${claimed?.job_id ?? ""}`),
    );
    expect(job?.status).toBe("claimed");
  });
});
