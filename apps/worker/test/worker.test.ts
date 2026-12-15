// LEV-003a: dispatch and read-only reconciliation (LEV-003 spec §1.1, §1.2, §5.1; ADR-001c).
// Two tenants with one site each (two sites), PGlite, an in-memory CMS.
import {
  type Db,
  actionEvents,
  actions,
  claimJobs,
  decideApproval,
  jobs,
  openWorkflow,
  proposeAction,
  publishAttempts,
  withOrg,
} from "@levyrail/db";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { runDispatch, runReconcile, tick } from "../src/index.js";
import { T0, type Tenant, tenant } from "../../../packages/db/test/action-fixtures.js";
import { freshPglite } from "../../../packages/db/test/pglite.js";
import { MemoryCms } from "./cms.js";

let db: Db;
let A: Tenant;
let B: Tenant;
let cms: MemoryCms;
let now: Date;
const at = (min: number) => new Date(T0.getTime() + min * 60_000);
const deps = () => ({ db, reader: cms, writer: cms, now: () => now });

beforeEach(async () => {
  ({ db } = await freshPglite());
  A = await tenant(db, "A", 2);
  B = await tenant(db, "B", 2);
  cms = new MemoryCms();
  now = T0;
});

/** Opens, proposes and approves one action of tenant t; its dispatch job is queued. */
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
        content: `Body ${key}`,
        expiresAt: at(60),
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
const claimOne = async (kind: string) => {
  const c = await claimJobs(db, now, 60, 10);
  const j = c.find((x) => x.kind === kind);
  if (j === undefined) throw new Error(`no ${kind} job`);
  return j;
};

describe("dispatch", () => {
  it("main flow on two tenants: one write each, SUCCEEDED, verify job queued", async () => {
    const a = await approved(A, "a");
    const b = await approved(B, "b");
    const results = await tick(deps(), 60, 10);
    expect(results.map((r) => r.result)).toEqual(["published", "published"]);
    expect(cms.writes).toBe(2);
    expect([await execution(a), await execution(b)]).toEqual(["SUCCEEDED", "SUCCEEDED"]);
    expect(
      (await db.select().from(jobs))
        .filter((j) => j.kind !== "receipt_sign" && j.kind !== "receipt_resign")
        .map((j) => `${j.kind}:${j.status}`)
        .sort(),
    ).toEqual(["dispatch:done", "dispatch:done", "verify:queued", "verify:queued"]);
  });

  it("write then timeout → UNKNOWN → reconcile reads the post → SUCCEEDED; one write", async () => {
    const a = await approved(A, "a");
    cms.mode = "timeout_after_write";
    expect(await runDispatch(deps(), await claimOne("dispatch"))).toBe("unknown");
    expect(await execution(a)).toBe("UNKNOWN");
    expect(await runReconcile(deps(), await claimOne("reconcile"))).toBe("succeeded");
    expect(await execution(a)).toBe("SUCCEEDED");
    expect(cms.writes).toBe(1);
  });

  it("held write: the untouched draft keeps UNKNOWN (no false FAILED); released → SUCCEEDED; one write", async () => {
    const a = await approved(A, "a");
    cms.mode = "hold";
    expect(await runDispatch(deps(), await claimOne("dispatch"))).toBe("unknown");
    expect(await runReconcile(deps(), await claimOne("reconcile"))).toBe("retry_scheduled");
    expect(await execution(a)).toBe("UNKNOWN");
    cms.release();
    now = at(2); // the next reconcile is due one minute after the first
    expect(await runReconcile(deps(), await claimOne("reconcile"))).toBe("succeeded");
    expect(await execution(a)).toBe("SUCCEEDED");
    expect(cms.writes).toBe(1);
    const failed = await db.select().from(actionEvents).where(eq(actionEvents.toStatus, "FAILED"));
    expect(failed).toEqual([]);
  });

  it("after the last scheduled read the action waits for a person: still UNKNOWN, no job left", async () => {
    const a = await approved(B, "b");
    cms.mode = "hold";
    await runDispatch(deps(), await claimOne("dispatch"));
    const results: string[] = [];
    for (let i = 0; i < 6; i++) {
      now = at(1000 * (i + 1));
      results.push(await runReconcile(deps(), await claimOne("reconcile")));
    }
    expect(results).toEqual([...Array<string>(5).fill("retry_scheduled"), "manual_check"]);
    expect(await execution(a)).toBe("UNKNOWN");
    expect(
      (await db.select().from(jobs))
        .filter((j) => j.status === "queued")
        .filter((j) => j.kind !== "receipt_sign" && j.kind !== "receipt_resign"),
    ).toEqual([]);
    expect(cms.writes).toBe(1);
  });

  it("a certain pre-write rejection → FAILED; no further write", async () => {
    const a = await approved(A, "a");
    cms.mode = "reject";
    expect(await runDispatch(deps(), await claimOne("dispatch"))).toBe("failed");
    expect(await execution(a)).toBe("FAILED");
    expect(await tick(deps(), 60, 10)).toEqual([]);
    expect(cms.writes).toBe(1);
  });

  it("lease expires while DISPATCHING → UNKNOWN + reconcile; the old claim cannot write its outcome; no second write", async () => {
    const a = await approved(A, "a");
    const job = await claimOne("dispatch");
    cms.mode = "timeout_after_write";
    // The worker stalls after T1 (attempt committed) until its lease is gone.
    const run = runDispatch(
      {
        ...deps(),
        beforeWrite: async () => {
          now = at(5);
          await claimJobs(db, now, 60, 10); // another worker: lease expired → reconcile
        },
      },
      job,
    );
    expect(await run).toBe("claim_lost");
    expect(await execution(a)).toBe("UNKNOWN");
    expect(await db.select().from(publishAttempts)).toHaveLength(1);
    // The stale worker re-checks its claim before the write and does not write at all
    // (this expected 1 before: that write after a lost lease was the bug #105 found).
    expect(cms.writes).toBe(0);
  });
});
