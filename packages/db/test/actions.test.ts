// LEV-002a-2: the action functions (open, propose, decide, cancel, expire, claim, dispatch, receipt).
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { CmsPost, CmsReader } from "@levyrail/contracts";
import {
  ActionError,
  type Db,
  actionEvents,
  beginDispatch,
  cancelAction,
  claimJobs,
  decideApproval,
  expireApprovals,
  jobs,
  openWorkflow,
  proposeAction,
  publishAttempts,
  readReceipt,
} from "../src/index.js";
import { T0, type Tenant, tenant } from "./action-fixtures.js";
import { freshPglite } from "./pglite.js";

/** Fake CMS: drafts by post id; tests change them to simulate edits after approval. */
class FakeCms implements CmsReader {
  readonly posts = new Map<string, CmsPost>();
  reads = 0;
  readPost(_site: { id: string }, postId: string): Promise<CmsPost> {
    this.reads++;
    return Promise.resolve(
      this.posts.get(postId) ?? {
        postId: "",
        status: "draft",
        version: "v1",
        title: "",
        content: "",
        link: "",
      },
    );
  }
}

const HOUR = 3_600_000;
const at = (ms: number) => new Date(T0.getTime() + ms);
let db: Db;
let A: Tenant;
let cms: FakeCms;

beforeEach(async () => {
  ({ db } = await freshPglite());
  A = await tenant(db, "A", 3);
  cms = new FakeCms();
  // The fixture's PGlite connection is the owner: give it the org context withOrg would set.
  await db.execute(`select set_config('app.org_id', '${A.org}', false)`);
});

const agent = () => ({ orgId: A.org, agentId: A.agent });
const user = () => ({ orgId: A.org, userId: A.user });
/** Drizzle wraps the Postgres error; the message is in the cause chain. */
const causes = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    const out: string[] = [];
    for (let e: unknown = err; e instanceof Error; e = e.cause) out.push(e.message);
    return out.join(" <- ");
  }
  return "succeeded";
};
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (e) {
    if (e instanceof ActionError) return e.code;
    throw e;
  }
};

async function proposed(content = "Hello\r\nworld", key = "a1") {
  const w = await openWorkflow(db, agent(), { idempotencyKey: `w-${key}`, siteId: A.site }, T0);
  const p = await proposeAction(
    db,
    cms,
    agent(),
    { idempotencyKey: key, workflowId: w.workflowId, title: "Title", content, expiresAt: at(HOUR) },
    T0,
  );
  return { w, p };
}

describe("openWorkflow", () => {
  it("same key + same input replays; other input is a conflict; empty pool stops", async () => {
    const a = await openWorkflow(db, agent(), { idempotencyKey: "k", siteId: A.site }, T0);
    const b = await openWorkflow(db, agent(), { idempotencyKey: "k", siteId: A.site }, T0);
    expect([a.created, b.created, b.workflowId]).toEqual([true, false, a.workflowId]);
    expect(
      await code(
        openWorkflow(db, agent(), { idempotencyKey: "k", siteId: crypto.randomUUID() }, T0),
      ),
    ).toBe("idempotency_conflict");
    await openWorkflow(db, agent(), { idempotencyKey: "k2", siteId: A.site }, T0);
    await openWorkflow(db, agent(), { idempotencyKey: "k3", siteId: A.site }, T0);
    expect(
      await code(openWorkflow(db, agent(), { idempotencyKey: "k4", siteId: A.site }, T0)),
    ).toBe("no_draft_available");
  });
});

describe("proposeAction", () => {
  it("freezes a normalised snapshot; same key + payload replays, other payload conflicts", async () => {
    const { w, p } = await proposed();
    const again = await proposeAction(
      db,
      cms,
      agent(),
      {
        idempotencyKey: "a1",
        workflowId: w.workflowId,
        title: "Title",
        content: "Hello\nworld",
        expiresAt: at(2 * HOUR),
      },
      T0,
    );
    // CRLF vs LF and another expiry give the same fingerprint: a replay.
    expect([again.created, again.actionId]).toEqual([false, p.actionId]);
    expect(
      await code(
        proposeAction(
          db,
          cms,
          agent(),
          {
            idempotencyKey: "a1",
            workflowId: w.workflowId,
            title: "Other",
            content: "x",
            expiresAt: at(HOUR),
          },
          T0,
        ),
      ),
    ).toBe("idempotency_conflict");
    const r = await readReceipt(db, A.org, p.actionId);
    expect((r.snapshot.content as { content: string }).content).toBe("Hello\nworld");
  });

  it("refuses a post that is no longer a draft", async () => {
    const w = await openWorkflow(db, agent(), { idempotencyKey: "w", siteId: A.site }, T0);
    cms.posts.set(w.postId, {
      postId: "",
      status: "publish",
      version: "v1",
      title: "",
      content: "",
      link: "",
    });
    expect(
      await code(
        proposeAction(
          db,
          cms,
          agent(),
          {
            idempotencyKey: "a",
            workflowId: w.workflowId,
            title: "t",
            content: "c",
            expiresAt: at(HOUR),
          },
          T0,
        ),
      ),
    ).toBe("draft_not_editable");
  });
});

describe("decide → dispatch", () => {
  it("approve writes the decision, AUTHORIZED, QUEUED and one dispatch job together", async () => {
    const { p } = await proposed();
    expect(
      await decideApproval(
        db,
        user(),
        p.actionId,
        { decision: "approve", snapshotHash: p.snapshotHash },
        T0,
      ),
    ).toBe("approved");
    expect(
      await code(
        decideApproval(
          db,
          user(),
          p.actionId,
          { decision: "approve", snapshotHash: p.snapshotHash },
          T0,
        ),
      ),
    ).toBe("not_pending");
    const j = await claimJobs(db, at(1000), 60);
    expect(j.map((x) => x.kind)).toEqual(["dispatch"]);
    const d = await beginDispatch(db, cms, j[0] as never, at(1000));
    expect(d.outcome).toBe("dispatch");
    const r = await readReceipt(db, A.org, p.actionId);
    expect(r.status).toMatchObject({ authorization: "AUTHORIZED", execution: "DISPATCHING" });
    expect(r.approval?.approverUserId).toBe(A.user);
    expect(r.attempts).toHaveLength(1);
  });

  it("a decision on another snapshot is refused", async () => {
    const { p } = await proposed();
    expect(
      await code(
        decideApproval(
          db,
          user(),
          p.actionId,
          { decision: "approve", snapshotHash: "0".repeat(64) },
          T0,
        ),
      ),
    ).toBe("snapshot_mismatch");
  });

  it("the draft edited after approval → INVALIDATED, no attempt", async () => {
    const { w, p } = await proposed();
    await decideApproval(
      db,
      user(),
      p.actionId,
      { decision: "approve", snapshotHash: p.snapshotHash },
      T0,
    );
    cms.posts.set(w.postId, {
      postId: "",
      status: "draft",
      version: "v2",
      title: "",
      content: "",
      link: "",
    });
    const [j] = await claimJobs(db, at(1000), 60);
    const d = await beginDispatch(db, cms, j as never, at(1000));
    expect(d).toEqual({ outcome: "stopped", reason: "draft_changed" });
    const r = await readReceipt(db, A.org, p.actionId);
    expect(r.status).toMatchObject({ authorization: "INVALIDATED", execution: "NOT_STARTED" });
    expect(r.status.closedAt).not.toBeNull();
    expect(await db.select().from(publishAttempts)).toEqual([]);
  });

  it("expired before dispatch → EXPIRED, no attempt; expireApprovals catches the rest", async () => {
    const { p } = await proposed();
    await decideApproval(
      db,
      user(),
      p.actionId,
      { decision: "approve", snapshotHash: p.snapshotHash },
      T0,
    );
    const [j] = await claimJobs(db, at(2 * HOUR), 60);
    expect(await beginDispatch(db, cms, j as never, at(2 * HOUR))).toMatchObject({
      outcome: "stopped",
    });
    expect((await readReceipt(db, A.org, p.actionId)).status.authorization).toBe("EXPIRED");
    const second = await proposed("other", "a2");
    expect(await expireApprovals(db, A.org, at(2 * HOUR))).toEqual([second.p.actionId]);
    expect(await db.select().from(publishAttempts)).toEqual([]);
  });

  it("cancel before the claim wins; after the dispatch it is too late", async () => {
    const one = await proposed("x", "c1");
    await decideApproval(
      db,
      user(),
      one.p.actionId,
      { decision: "approve", snapshotHash: one.p.snapshotHash },
      T0,
    );
    expect(await cancelAction(db, agent(), one.p.actionId, T0)).toBe("cancelled");
    expect((await db.select().from(jobs)).map((j) => j.status)).toEqual(["cancelled"]);
    const two = await proposed("y", "c2");
    await decideApproval(
      db,
      user(),
      two.p.actionId,
      { decision: "approve", snapshotHash: two.p.snapshotHash },
      T0,
    );
    const [j] = await claimJobs(db, at(1000), 60);
    await beginDispatch(db, cms, j as never, at(1000));
    expect(await code(cancelAction(db, agent(), two.p.actionId, at(2000)))).toBe("too_late");
  });

  it("a lost dispatch lease after the attempt: reconcile, UNKNOWN, never a second attempt", async () => {
    const { p } = await proposed();
    await decideApproval(
      db,
      user(),
      p.actionId,
      { decision: "approve", snapshotHash: p.snapshotHash },
      T0,
    );
    const [j] = await claimJobs(db, at(1000), 60);
    await beginDispatch(db, cms, j as never, at(1000));
    // The worker dies after writing its attempt; the lease runs out.
    const again = await claimJobs(db, at(120_000), 60);
    expect(again.map((x) => x.kind)).toEqual(["reconcile"]);
    expect((await readReceipt(db, A.org, p.actionId)).status.execution).toBe("UNKNOWN");
    // Neither the old dispatch claim nor the reconcile claim can start a dispatch.
    expect(await causes(beginDispatch(db, cms, j as never, at(120_000)))).toMatch(
      /not a live dispatch claim/,
    );
    expect(await causes(beginDispatch(db, cms, again[0] as never, at(120_000)))).toMatch(
      /not a live dispatch claim/,
    );
    expect(await db.select().from(publishAttempts)).toHaveLength(1);
  });

  it("the same live claim delivered twice keeps the dispatch job, so its expiry still reconciles", async () => {
    // Codex, #59 at 78eead2: claim at +1s for 5s, dispatch at +2s, again at +3s, claim at +7s.
    const { p } = await proposed();
    await decideApproval(
      db,
      user(),
      p.actionId,
      { decision: "approve", snapshotHash: p.snapshotHash },
      T0,
    );
    const [j] = await claimJobs(db, at(1000), 5);
    expect((await beginDispatch(db, cms, j as never, at(2000))).outcome).toBe("dispatch");
    expect((await beginDispatch(db, cms, j as never, at(3000))).outcome).toBe("skipped");
    expect((await db.select().from(jobs)).map((x) => `${x.kind}:${x.status}`)).toEqual([
      "dispatch:claimed",
    ]);
    const again = await claimJobs(db, at(7000), 5);
    expect(again.map((x) => x.kind)).toEqual(["reconcile"]);
    expect((await readReceipt(db, A.org, p.actionId)).status.execution).toBe("UNKNOWN");
    expect(await db.select().from(publishAttempts)).toHaveLength(1);
  });

  it("a lost dispatch lease before the attempt: dispatched again; the stale token is fenced off", async () => {
    const { p } = await proposed();
    await decideApproval(
      db,
      user(),
      p.actionId,
      { decision: "approve", snapshotHash: p.snapshotHash },
      T0,
    );
    const [stale] = await claimJobs(db, at(1000), 60);
    const [fresh] = await claimJobs(db, at(62_000), 60);
    expect([fresh?.kind, fresh?.jobId]).toEqual(["dispatch", stale?.jobId]);
    expect(await causes(beginDispatch(db, cms, stale as never, at(63_000)))).toMatch(
      /not a live dispatch claim/,
    );
    expect(await db.select().from(publishAttempts)).toEqual([]);
    expect((await beginDispatch(db, cms, fresh as never, at(63_000))).outcome).toBe("dispatch");
    expect(await db.select().from(publishAttempts)).toHaveLength(1);
  });

  it("a valid claim of one action cannot dispatch another action of the same client", async () => {
    const one = await proposed("one", "x1");
    const two = await proposed("two", "x2");
    for (const x of [one, two])
      await decideApproval(
        db,
        user(),
        x.p.actionId,
        { decision: "approve", snapshotHash: x.p.snapshotHash },
        T0,
      );
    const claims = await claimJobs(db, at(1000), 60);
    const c1 = claims.find((c) => c.actionId === one.p.actionId);
    if (c1 === undefined) throw new Error("no claim");
    expect(
      await causes(beginDispatch(db, cms, { ...c1, actionId: two.p.actionId }, at(1000))),
    ).toMatch(/not a live dispatch claim/);
    expect(await db.select().from(publishAttempts)).toEqual([]);
  });

  it("the draft content changed within the same second (same modified_gmt) → INVALIDATED", async () => {
    const { w, p } = await proposed();
    await decideApproval(
      db,
      user(),
      p.actionId,
      { decision: "approve", snapshotHash: p.snapshotHash },
      T0,
    );
    const same = await cms.readPost({ id: A.site }, w.postId);
    cms.posts.set(w.postId, { ...same, content: "edited by someone else" });
    const [j] = await claimJobs(db, at(1000), 60);
    expect(await beginDispatch(db, cms, j as never, at(1000))).toEqual({
      outcome: "stopped",
      reason: "draft_changed",
    });
    expect(await db.select().from(publishAttempts)).toEqual([]);
  });

  it("rollback in the middle of a decision leaves no event or job behind", async () => {
    const { p } = await proposed();
    await expect(
      db.transaction(async (tx) => {
        await decideApproval(
          tx,
          user(),
          p.actionId,
          { decision: "approve", snapshotHash: p.snapshotHash },
          T0,
        );
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await db.select().from(jobs)).toEqual([]);
    expect(
      await db.select().from(actionEvents).where(eq(actionEvents.actionId, p.actionId)),
    ).toEqual([]);
    expect((await readReceipt(db, A.org, p.actionId)).status.authorization).toBe("PENDING");
  });
});
