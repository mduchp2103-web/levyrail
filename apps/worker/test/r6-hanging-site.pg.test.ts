// F14-26 (R6 audit): one tenant's site that never answers the draft read must not hold back
// another tenant's work, and its own expired offers end. Real Postgres, real runLoop, a virtual
// clock: the hanging read costs 10 s of it (the WordPress adapter's fixed deadline); lease 60 s,
// batch 10, job budget 35 s, as in production. The first three cases are the audit's, with its two
// expectations kept; the last two pin the time it takes (review of #2583).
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

describePg("R6: a site that never answers", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant>;
  const memory = new MemoryCms();
  let n = 0;
  const fresh = async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 30, org));
    }
  };
  async function approved(t: Tenant, at: Date, expiresAt = new Date(T0.getTime() + 3_600_000)) {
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
          expiresAt,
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
  const rows = (ids: string[]) =>
    queryRows<{ id: string; s: string; claims: number; js: string }>(
      pgx.admin,
      sql`select a.id, a.execution_status as s, j.claims, j.status as js from actions a join jobs j on j.action_id = a.id and j.kind = 'dispatch' where a.id = any(${`{${ids.join(",")}}`}::uuid[])`,
    );

  /** Runs the real loop on a virtual clock from `start` until `end`; A's site hangs. */
  async function run(start: number, end: number): Promise<number> {
    let clock = start;
    let hangs = 0;
    const cms = {
      readPost: async (site: CmsSiteRef, postId: string): Promise<CmsPost> => {
        if (site.id === ten.A.site) {
          hangs++;
          clock += 10_000; // the WordPress adapter's 10 s deadline passes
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
      { db: app, reader: cms, writer: cms, now, jobBudgetMs: 35_000 },
      { leaseSeconds: 60, pollMs: 1000, batch: 10 },
      stop.signal,
      wait,
    );
    return hangs;
  }

  for (const nA of [20, 3, 2]) {
    it(`A has ${String(nA)} approved actions on a site that hangs; B has one on a healthy site`, async () => {
      await fresh();
      const aIds: string[] = [];
      for (let i = 0; i < nA; i++) aIds.push(await approved(ten.A, T0));
      // B's action is queued one second after A's (a later run_after).
      const bId = await approved(ten.B, new Date(T0.getTime() + 1_000));
      const hangs = await run(T0.getTime() + 60_000, T0.getTime() + 3 * 3_600_000);
      const a = await rows(aIds);
      const [b] = await rows([bId]);
      await pgx.close();
      // What a sound system would show: B published, A's offers (expired two hours ago) closed.
      expect(b?.s).toBe("SUCCEEDED");
      expect(a.every((r) => r.s !== "QUEUED")).toBe(true);
      expect(hangs).toBeGreaterThan(0);
    }, 120_000);
  }

  it("A's other kinds of jobs are not held back by its hanging site", async () => {
    await fresh();
    for (let i = 0; i < 3; i++) await approved(ten.A, T0);
    const other = await approved(ten.A, T0);
    // A job of another kind for A, due one second after the first claim.
    const [job] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into jobs (id, org_id, kind, action_id, run_after)
          values (gen_random_uuid(), ${ten.A.org}::uuid, 'expire', ${other}::uuid, ${new Date(T0.getTime() + 61_000).toISOString()}::timestamptz)
          returning id`,
    );
    // Stopped well inside the first lease (60 s from T0 + 60 s).
    await run(T0.getTime() + 60_000, T0.getTime() + 100_000);
    const [j] = await queryRows<{ status: string }>(
      pgx.admin,
      sql`select status from jobs where id = ${job?.id ?? ""}::uuid`,
    );
    await pgx.close();
    expect(j?.status).toBe("done");
  });

  it("A's expired offers on the hanging site do not hold B back", async () => {
    await fresh();
    const expiry = new Date(T0.getTime() + 600_000);
    for (let i = 0; i < 20; i++) await approved(ten.A, T0, expiry);
    const bId = await approved(ten.B, new Date(T0.getTime() + 1_000), new Date(T0.getTime() + 7_200_000)); // prettier-ignore
    // Every A offer has expired, and its site still hangs: one slow read, then B.
    const start = expiry.getTime() + 1_000;
    await run(start, start + 40_000);
    const [b] = await rows([bId]);
    await pgx.close();
    expect(b?.s).toBe("SUCCEEDED");
  });
});
