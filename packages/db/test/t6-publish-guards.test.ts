// T6-1 and T6-4: two guards of a publish that no test held. The dispatch reads the draft's status, not
// only its version and text (hard rule 4), and a reconcile settles an unknown write only on the text
// that was approved (hard rules 5 and 6). Two tenants, each with its own sites and drafts.
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { CmsPost } from "@levyrail/contracts";
import {
  type Db,
  actionEvents,
  beginDispatch,
  claimJobs,
  decideApproval,
  jobs,
  openWorkflow,
  proposeAction,
  publishAttempts,
  readReceipt,
  recordDispatchOutcome,
  recordReconcile,
} from "../src/index.js";
import { T0, type Tenant, tenant } from "./action-fixtures.js";
import { freshPglite } from "./pglite.js";

const at = (ms: number) => new Date(T0.getTime() + ms);
const DRAFT: CmsPost = {
  postId: "",
  status: "draft",
  version: "v1",
  title: "",
  content: "",
  link: "",
};
let db: Db;
let tenants: Tenant[];
beforeEach(async () => {
  ({ db } = await freshPglite());
  tenants = [await tenant(db, "A", 1), await tenant(db, "B", 1)];
});

/** The org context `withOrg` would set: the fixture's connection is the owner's. */
const as = (t: Tenant) => db.execute(`select set_config('app.org_id', '${t.org}', false)`);
const cms = (post: CmsPost) => ({ readPost: () => Promise.resolve(post) });
const refs = (t: Tenant) => ({ orgId: t.org, agentId: t.agent });

/** An approved publish of `t`, and its claimed dispatch job. */
async function approved(t: Tenant) {
  await as(t);
  const w = await openWorkflow(db, refs(t), { idempotencyKey: "w", siteId: t.site }, T0);
  const p = await proposeAction(
    db,
    cms(DRAFT),
    refs(t),
    {
      idempotencyKey: "a",
      workflowId: w.workflowId,
      title: "Title",
      content: "Hello",
      expiresAt: at(3_600_000),
    },
    T0,
  );
  await decideApproval(
    db,
    { orgId: t.org, userId: t.user },
    p.actionId,
    { decision: "approve", snapshotHash: p.snapshotHash },
    T0,
  );
  const job = (await claimJobs(db, at(1000), 60)).find((j) => j.actionId === p.actionId);
  if (job?.kind !== "dispatch") throw new Error("no dispatch job");
  return { actionId: p.actionId, job };
}

describe("dispatch: the draft's status (T6-4)", () => {
  it.each(["publish", "pending", "private", "future", "trash"])(
    "a post that is now %s, with its version and text unchanged, is INVALIDATED with no attempt",
    async (status) => {
      for (const t of tenants) {
        const { actionId, job } = await approved(t);
        expect(await beginDispatch(db, cms({ ...DRAFT, status }), job, at(1000))).toEqual({
          outcome: "stopped",
          reason: "draft_changed",
        });
        expect((await readReceipt(db, t.org, actionId)).status).toMatchObject({
          authorization: "INVALIDATED",
          execution: "NOT_STARTED",
        });
      }
      expect(await db.select().from(publishAttempts)).toEqual([]);
    },
  );
});

describe("reconcile: the approved text (T6-1)", () => {
  /** The write went out and its outcome is unknown; the claimed reconcile job. */
  async function unknown(t: Tenant) {
    const { actionId, job } = await approved(t);
    expect((await beginDispatch(db, cms(DRAFT), job, at(1000))).outcome).toBe("dispatch");
    const lost = { kind: "unknown", reason: "timeout" } as const;
    expect(await recordDispatchOutcome(db, job, 1, lost, at(2000))).toBe("recorded");
    return { actionId, job: await reconcileJob(actionId, at(3000)) };
  }
  async function reconcileJob(actionId: string, now: Date) {
    const job = (await claimJobs(db, now, 60)).find((j) => j.actionId === actionId);
    if (job?.kind !== "reconcile") throw new Error("no reconcile job");
    return job;
  }
  const live: CmsPost = { ...DRAFT, status: "publish", version: "v2", title: "Title", content: "Hello" }; // prettier-ignore

  it("a published post with another title or text stays UNKNOWN and is read again; the approved text settles it", async () => {
    for (const t of tenants) {
      const { actionId, job } = await unknown(t);
      const execution = async () => (await readReceipt(db, t.org, actionId)).status.execution;
      const kinds = async () =>
        (await db.select().from(jobs).where(eq(jobs.actionId, actionId))).map((j) => j.kind);

      const otherText = { ...live, content: "Hello, edited" };
      expect(await recordReconcile(db, job, otherText, at(3000))).toBe("retry_scheduled");
      expect(await execution()).toBe("UNKNOWN");
      expect(await kinds()).not.toContain("verify");

      const second = await reconcileJob(actionId, at(3000 + 60_000));
      const otherTitle = { ...live, title: "Another title" };
      expect(await recordReconcile(db, second, otherTitle, at(3000 + 60_000))).toBe(
        "retry_scheduled",
      );
      expect(await execution()).toBe("UNKNOWN");

      const third = await reconcileJob(actionId, at(3000 + 6 * 60_000));
      expect(await recordReconcile(db, third, live, at(3000 + 6 * 60_000))).toBe("succeeded");
      expect(await execution()).toBe("SUCCEEDED");
      expect(await kinds()).toContain("verify");
      const events = await db
        .select()
        .from(actionEvents)
        .where(eq(actionEvents.actionId, actionId));
      expect(events.filter((e) => e.reason === "reconciled_published")).toHaveLength(1);
    }
  });
});
