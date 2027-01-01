// L2-3 (round 2, load): the worker ran the jobs of a claimed batch one at a time, so its
// throughput was bound by the slowest customer site. With `concurrency` above 1 it runs up to that
// many orgs' jobs at once; each org's own jobs still run one at a time, in claim order (the
// slow-org accounting of F16-48 stays per org). The default, 1, is the loop as it was. Real
// Postgres, real runLoop, a site whose draft read takes real time; two tenants, two sites.
import type { CmsPost, CmsSiteRef } from "@levyrail/contracts";
import { type Db, decideApproval, openWorkflow, proposeAction, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runLoop } from "../src/index.js";
import { type Tenant, tenant } from "../../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { MemoryCms } from "./cms.js";

const READ_MS = 150;

describePg("L2-3: bounded concurrency across orgs", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let memory: MemoryCms;
  let n = 0;

  beforeEach(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    memory = new MemoryCms();
  });
  afterEach(async () => {
    await pgx.close();
  });

  async function approved(t: Tenant): Promise<string> {
    const key = `k${String(n++)}`;
    // The loop runs on the real clock, so the action is proposed and approved now.
    const at = new Date();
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
          expiresAt: new Date(at.getTime() + 3_600_000),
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
  const statuses = async (ids: string[]) =>
    (
      await queryRows<{ s: string }>(
        pgx.admin,
        sql`select execution_status as s from actions where id = any(${`{${ids.join(",")}}`}::uuid[]) order by id`,
      )
    ).map((r) => r.s);

  /** Runs the real loop until every action has left the queue; returns what the site saw. */
  async function run(ids: string[], siteOrg: Map<string, string>, concurrency?: number) {
    let inFlight = 0;
    let most = 0;
    const perOrg = new Map<string, number>();
    let mostPerOrg = 0;
    const cms = {
      readPost: async (site: CmsSiteRef, postId: string): Promise<CmsPost> => {
        const org = siteOrg.get(site.id) ?? "";
        inFlight++;
        perOrg.set(org, (perOrg.get(org) ?? 0) + 1);
        most = Math.max(most, inFlight);
        mostPerOrg = Math.max(mostPerOrg, perOrg.get(org) ?? 0);
        await new Promise((r) => setTimeout(r, READ_MS));
        inFlight--;
        perOrg.set(org, (perOrg.get(org) ?? 0) - 1);
        return memory.readPost(site, postId);
      },
      publishPost: memory.publishPost.bind(memory),
    };
    const stop = new AbortController();
    let polls = 0;
    const wait = async (ms: number, signal: AbortSignal) => {
      polls++;
      const left = (await statuses(ids)).filter((s) => s === "NOT_STARTED" || s === "RUNNING");
      if (left.length === 0 || polls > 50) stop.abort();
      if (!signal.aborted) await new Promise((r) => setTimeout(r, Math.min(ms, 20)));
    };
    await runLoop(
      { db: pgx.worker, reader: cms, writer: cms, now: () => new Date(), jobBudgetMs: 27_000 },
      {
        leaseSeconds: 60,
        pollMs: 1000,
        batch: 10,
        ...(concurrency === undefined ? {} : { concurrency }),
      },
      stop.signal,
      wait,
    );
    return { most, mostPerOrg };
  }

  async function world() {
    const ten: Tenant[] = [];
    const siteOrg = new Map<string, string>();
    for (const k of ["A", "B", "C"] as const) {
      const org = await createOrg(pgx.admin, `L23${k}`);
      const t = await withOrg(app, org, (tx) => tenant(tx, `L23${k}`, 2, org));
      ten.push(t);
      siteOrg.set(t.site, t.org);
    }
    const ids: string[] = [];
    // Two publishes per org, so a group has more than one job and its order matters.
    for (const t of ten) ids.push(await approved(t), await approved(t));
    return { ids, siteOrg };
  }

  it("with concurrency 2: two orgs' reads at once, never two of one org; every publish once", async () => {
    const { ids, siteOrg } = await world();
    const seen = await run(ids, siteOrg, 2);
    expect(seen).toEqual({ most: 2, mostPerOrg: 1 });
    expect(await statuses(ids)).toEqual(ids.map(() => "SUCCEEDED"));
    // Hard rule 5: one write per action, none sent twice.
    expect(memory.writes).toBe(ids.length);
  });

  it("by default (1): one read at a time, as before; every publish once", async () => {
    const { ids, siteOrg } = await world();
    const seen = await run(ids, siteOrg);
    expect(seen).toEqual({ most: 1, mostPerOrg: 1 });
    expect(await statuses(ids)).toEqual(ids.map(() => "SUCCEEDED"));
    expect(memory.writes).toBe(ids.length);
  });
});
