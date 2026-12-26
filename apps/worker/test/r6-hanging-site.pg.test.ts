// F14-26 (R6 audit): one tenant's site that never answers the draft read must not hold back
// another tenant's work, and its own expired offers end. Real Postgres, real runLoop, a virtual
// clock: the hanging read costs 10 s of it (the WordPress adapter's fixed deadline); lease 60 s,
// batch 10, job budget 35 s, as in production. Written by the audit; three expectations kept.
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
          expiresAt: new Date(T0.getTime() + 3_600_000),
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

  for (const nA of [20, 3, 2]) {
    it(`A has ${String(nA)} approved actions on a site that hangs; B has one on a healthy site`, async () => {
      await fresh();
      let clock = T0.getTime() + 60_000;
      const aIds: string[] = [];
      for (let i = 0; i < nA; i++) aIds.push(await approved(ten.A, T0));
      // B's action is queued one second after A's (a later run_after).
      const bId = await approved(ten.B, new Date(T0.getTime() + 1_000));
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
      const end = T0.getTime() + 3 * 3_600_000; // two hours after every approval offer expired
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
      const a = await rows(aIds);
      const [b] = await rows([bId]);
      await pgx.close();
      // What a sound system would show: B published, A's offers (expired two hours ago) closed.
      expect(b?.s).toBe("SUCCEEDED");
      expect(a.every((r) => r.s !== "QUEUED")).toBe(true);
    });
  }
});
