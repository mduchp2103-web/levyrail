// F16-48 (audit round 3, R2): any number of tenants whose sites never answer the draft read must
// not hold back another tenant's publish. Real Postgres, real runLoop, a virtual clock: each
// hanging read costs 10 s of it (the WordPress adapter's fixed deadline); lease 60 s, batch 10,
// job budget 27 s, as in production. Phase 1: N sites hang at once, unseen before; the healthy
// publishes are read within the first round, about ceil(N x 10 s / 27 s) leases. Phase 2: a
// publish approved after that round is read within two leases, whatever N is.
import type { CmsPost, CmsSiteRef } from "@levyrail/contracts";
import { type Db, decideApproval, openWorkflow, proposeAction, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { runLoop } from "../src/index.js";
import { T0, type Tenant, tenant } from "../../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { MemoryCms } from "./cms.js";

const LEASE_MS = 60_000;
const READ_MS = 10_000;
const BUDGET_MS = 27_000;

describePg("F16-48: many sites that never answer", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const memory = new MemoryCms();
  let n = 0;

  async function approved(t: Tenant, at: Date) {
    const key = `k${String(n++)}`;
    return withOrg(app, t.org, async (tx) => {
      const w = await openWorkflow(
        tx,
        { orgId: t.org, agentId: t.agent },
        { idempotencyKey: key, siteId: t.site },
        at,
      );
      const p = await proposeAction(
        tx,
        memory,
        { orgId: t.org, agentId: t.agent },
        {
          idempotencyKey: key,
          workflowId: w.workflowId,
          title: `T ${key}`,
          content: `B ${key}`,
          expiresAt: new Date(T0.getTime() + 3 * 3_600_000),
        },
        at,
      );
      await decideApproval(
        tx,
        { orgId: t.org, userId: t.user },
        p.actionId,
        { decision: "approve", snapshotHash: p.snapshotHash },
        at,
      );
      return p.actionId;
    });
  }
  /** The org's row of org_site_slowness (0194), as the worker's notes left it. */
  const slowness = async (t: Tenant) =>
    (
      await queryRows<{ strikes: number; until: string }>(
        pgx.admin,
        sql`select strikes, slow_until::text as until from org_site_slowness where org_id = ${t.org}::uuid`,
      )
    )[0];
  const status = async (id: string) =>
    (
      await queryRows<{ s: string }>(
        pgx.admin,
        sql`select execution_status as s from actions where id = ${id}::uuid`,
      )
    )[0]?.s;

  /** Runs the real loop on a virtual clock from `start` until `end`; the sites in `hanging` hang. */
  async function run(hanging: Set<string>, start: number, end: number): Promise<number> {
    let clock = start;
    let reads = 0;
    const cms = {
      readPost: async (site: CmsSiteRef, postId: string): Promise<CmsPost> => {
        if (hanging.has(site.id)) {
          reads++;
          clock += READ_MS;
          throw new Error("timeout");
        }
        return memory.readPost(site, postId);
      },
      publishPost: memory.publishPost.bind(memory),
    };
    const stop = new AbortController();
    const wait = async (ms: number) => {
      clock += ms;
      if (clock >= end) stop.abort();
      await new Promise((r) => setTimeout(r, 0));
    };
    const now = () => {
      if (clock >= end) stop.abort();
      return new Date(clock);
    };
    await runLoop(
      { db: pgx.worker, reader: cms, writer: cms, now, jobBudgetMs: BUDGET_MS },
      { leaseSeconds: LEASE_MS / 1000, pollMs: 1000, batch: 10 },
      stop.signal,
      wait,
    );
    return reads;
  }

  // C4 condition 1 (no starvation): a slow org is not left behind for good while a healthy org
  // always has a job due. Its oldest job is read again once its slow time has passed (a probe),
  // and every healthy publish still goes out.
  it("one slow org is read again while a healthy org always has a publish due", async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    const mk = async (name: string) => {
      const org = await createOrg(pgx.admin, name);
      return withOrg(app, org, (tx) => tenant(tx, name, 24, org));
    };
    const [h, g] = [await mk("H"), await mk("G")];
    await approved(h, T0);
    const start = T0.getTime() + 2_000;
    const end = start + 5 * LEASE_MS;
    const healthy: string[] = [];
    for (let at = T0.getTime(); at < end - 20_000; at += 20_000)
      healthy.push(await approved(g, new Date(at)));
    const reads = await run(new Set([h.site]), start, end);
    const done = await Promise.all(healthy.map(status));
    await pgx.close();
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(done).toEqual(healthy.map(() => "SUCCEEDED"));
  });

  // A slow org whose site answers again is noted fast through the loop: strikes back to 0, and
  // both of its publishes go out.
  it("an org whose site hangs once and then answers is reset by the loop", async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    const org = await createOrg(pgx.admin, "R");
    const r = await withOrg(app, org, (tx) => tenant(tx, "R", 4, org));
    const ids = [await approved(r, T0), await approved(r, T0)];
    let first = true;
    const once = {
      has: (site: string) => {
        if (site !== r.site || !first) return false;
        first = false;
        return true;
      },
    } as unknown as Set<string>;
    const start = T0.getTime() + 2_000;
    const reads = await run(once, start, start + 4 * LEASE_MS);
    const done = await Promise.all(ids.map(status));
    const note = await slowness(r);
    await pgx.close();
    expect(reads).toBe(1);
    expect(done).toEqual(["SUCCEEDED", "SUCCEEDED"]);
    expect(note?.strikes).toBe(0);
  });

  for (const hangingOrgs of [4, 10, 30]) {
    it(`${String(hangingOrgs)} orgs whose sites hang; two healthy orgs`, async () => {
      pgx = await freshPostgres();
      app = pgx.app;
      const mk = async (name: string) => {
        const org = await createOrg(pgx.admin, name);
        return withOrg(app, org, (tx) => tenant(tx, name, 4, org));
      };
      const hang: Tenant[] = [];
      for (let i = 0; i < hangingOrgs; i++) hang.push(await mk(`H${String(i)}`));
      const [g1, g2] = [await mk("G1"), await mk("G2")];
      const hanging = new Set(hang.map((t) => t.site));
      // Every hanging org has one approved publish due at T0; the healthy ones are due a second
      // later, so the claim order (run_after) puts every hanging one first.
      for (const t of hang) await approved(t, T0);
      const h1 = await approved(g1, new Date(T0.getTime() + 1_000));
      const h2 = await approved(g2, new Date(T0.getTime() + 1_000));

      // Phase 1: the first round, every hanging site seen for the first time.
      const leases = Math.ceil((hangingOrgs * READ_MS) / BUDGET_MS) + 2;
      const start = T0.getTime() + 2_000;
      const end1 = start + leases * LEASE_MS;
      const reads1 = await run(hanging, start, end1);
      const phase1 = [await status(h1), await status(h2)];

      // Phase 2: a new publish of a healthy org, after the first round.
      const h3 = await approved(g1, new Date(end1));
      await run(hanging, end1, end1 + 2 * LEASE_MS + 10_000);
      const phase2 = await status(h3);
      // The worker's notes reached the database: every hanging org, and no healthy one.
      const notes = await Promise.all(hang.map(slowness));
      const healthyNotes = [await slowness(g1), await slowness(g2)];
      await pgx.close();

      expect(notes.every((r) => r !== undefined && r.strikes >= 1)).toBe(true);
      expect(healthyNotes).toEqual([undefined, undefined]);

      expect(reads1).toBeGreaterThanOrEqual(1);
      expect(phase1).toEqual(["SUCCEEDED", "SUCCEEDED"]);
      expect(phase2).toBe("SUCCEEDED");
    });
  }
});
