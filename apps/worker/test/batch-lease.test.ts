// LEV-003d (independent review of #121, B1): jobs of one claimed batch share one lease. A job
// starts only if its time budget is still left on that lease; otherwise it is left untouched (no
// read, no attempt) and handed out again when the lease ends. Two tenants, PGlite, fake clock.
import {
  type Db,
  actions,
  decideApproval,
  openWorkflow,
  proposeAction,
  publishAttempts,
  withOrg,
} from "@levyrail/db";
import { eq } from "drizzle-orm";
import { beforeEach, expect, it } from "vitest";
import { tick } from "../src/index.js";
import { T0, type Tenant, tenant } from "../../../packages/db/test/action-fixtures.js";
import { freshPglite } from "../../../packages/db/test/pglite.js";
import { MemoryCms } from "./cms.js";

let db: Db;
let A: Tenant;
let B: Tenant;
let cms: MemoryCms;
let now: Date;
const at = (s: number) => new Date(T0.getTime() + s * 1000);

beforeEach(async () => {
  ({ db } = await freshPglite());
  A = await tenant(db, "A", 2);
  B = await tenant(db, "B", 2);
  cms = new MemoryCms();
  now = T0;
});

async function approved(t: Tenant, key: string) {
  return withOrg(db, t.org, async (tx) => {
    const w = await openWorkflow(
      tx,
      { orgId: t.org, agentId: t.agent },
      { idempotencyKey: key, siteId: t.site },
      T0,
    );
    const p = await proposeAction(
      tx,
      cms,
      { orgId: t.org, agentId: t.agent },
      {
        idempotencyKey: key,
        workflowId: w.workflowId,
        title: `T ${key}`,
        content: `B ${key}`,
        expiresAt: at(3600),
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
    return p.actionId;
  });
}
const execution = async (id: string) =>
  (await db.select().from(actions).where(eq(actions.id, id)))[0]?.executionStatus;

it("a job with too little lease left is not started: no read, no attempt; it runs once after the lease ends", async () => {
  const ids = [await approved(A, "a"), await approved(B, "b")];
  // The first job's write takes 50 s of the 60 s lease; 10 s are left for the second job,
  // which needs 25 s (two 10 s deadlines + 5 s).
  const plain = { db, reader: cms, writer: cms, now: () => now };
  const deps = {
    ...plain,
    beforeWrite: () => {
      now = at(50);
      return Promise.resolve();
    },
  };
  const first = await tick(deps, 60, 10);
  expect(first.map((r) => r.result)).toEqual(["published", "deferred"]);
  expect(cms.writes).toBe(1);
  const deferred = first[1]?.job.actionId ?? "";
  expect(await execution(deferred)).toBe("QUEUED");
  expect(
    await db.select().from(publishAttempts).where(eq(publishAttempts.actionId, deferred)),
  ).toEqual([]);
  // Before the lease ends nobody can take it; after it ends it is handed out again, once.
  now = at(55);
  expect(await tick(plain, 60, 10)).toEqual([]);
  now = at(61);
  const second = await tick(plain, 60, 10);
  expect(second.map((r) => [r.job.actionId, r.result])).toEqual([[deferred, "published"]]);
  expect(cms.writes).toBe(2);
  expect(await Promise.all(ids.map(execution))).toEqual(["SUCCEEDED", "SUCCEEDED"]);
});

it("a job budget larger than the lease is refused instead of deferring every job forever", async () => {
  await approved(A, "c");
  const deps = { db, reader: cms, writer: cms, now: () => now, jobBudgetMs: 61_000 };
  await expect(tick(deps, 60, 10)).rejects.toThrow("job budget must fit in the lease");
  expect(cms.writes).toBe(0);
});
