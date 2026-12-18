// ADR-020 §3.2, §5 test 27 (first half), §6 item 2a: the dispatch of an undo. The post is read
// first; a version, status or text other than the original's evidence left stops the undo
// INVALIDATED with no attempt and no write. A matching read gives one attempt before the call;
// the outcome keeps no link of the draft; an unknown outcome is settled by a read only.
// Two tenants with two sites each (rule 16).
import { type CmsPost, cmsContentHash, cmsUnpublishSnapshot } from "@levyrail/contracts";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ClaimedJob,
  actionEvents,
  actionSnapshots,
  beginDispatch,
  beginDispatchWithRead,
  claimJobs,
  jobs,
  publishAttempts,
  recordDispatchOutcome,
  recordReconcile,
  withOrg,
} from "../src/index.js";
import { T0, authorize, queue } from "./action-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";
import { type Action, HOUR, type UndoTenant, undoFixtures } from "./undo-fixtures.js";

const NOW = new Date(T0.getTime() + 60_000);
const VERSION = "2027-03-04T09:00:00";
const TEXT = { title: "Title", content: "Body" };
const HASH = cmsContentHash(TEXT.title, TEXT.content);

describePg("dispatching the undo of a published post (real Postgres)", () => {
  let pgx: FreshPostgres;
  const fx = undoFixtures(() => pgx);
  const ten = {} as Record<"A" | "B", UndoTenant>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    ten.A = await fx.undoTenant("UdA");
    ten.B = await fx.undoTenant("UdB");
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** An approved, queued undo of a published original of `t`, with its stored snapshot. */
  const queuedUndo = async (
    t: UndoTenant,
    over: {
      draftVersion?: string;
      postId?: string;
      originalHash?: string;
      stored?: (s: Record<string, unknown>) => unknown;
    } = {},
  ) => {
    const o = await fx.cmsOriginal(t, "SUCCEEDED");
    const { snapshot, hash } = cmsUnpublishSnapshot({
      org_id: t.org,
      agent_id: o.agentId,
      site_id: o.siteId ?? "",
      post_id: over.postId ?? o.postId ?? "",
      undoes_action_id: o.id,
      original_snapshot_hash: over.originalHash ?? o.snapshotHash,
      target_state: { status: "publish", modified_gmt: VERSION, content_hash: HASH },
      summary: null,
      expires_at: new Date(T0.getTime() + HOUR).toISOString(),
    });
    const u = await fx.cmsUndo(t, o, {
      snapshotHash: hash,
      draftVersion: over.draftVersion ?? VERSION,
    });
    await withOrg(pgx.app, t.org, async (tx) => {
      await tx.insert(actionSnapshots).values({
        orgId: t.org,
        actionId: u.id,
        schemaVersion: snapshot.schema,
        content: over.stored?.({ ...snapshot }) ?? snapshot,
        hash,
      });
      // An approval bound to another hash is refused by the database (check_approval).
      await authorize(tx, t, u);
      await queue(tx, t, u);
    });
    return { o, u, snapshot };
  };
  const claim = async (u: Action, kind: ClaimedJob["kind"], at = NOW): Promise<ClaimedJob> => {
    const got = await claimJobs(pgx.app, at, 60, 100, [kind]);
    const j = got.find((x) => x.actionId === u.id);
    if (j === undefined) throw new Error(`no ${kind} job for the undo`);
    return j;
  };
  const read = (over: Partial<CmsPost> = {}): CmsPost => ({
    postId: "1",
    status: "publish",
    version: VERSION,
    ...TEXT,
    link: "https://a.example.com/published/1/",
    ...over,
  });
  const attempts = async (id: string) =>
    (await pgx.admin.select().from(publishAttempts).where(eq(publishAttempts.actionId, id))).length;

  it("test 27: a post moved since the original's evidence stops the undo INVALIDATED with no attempt", async () => {
    const cases: [string, UndoTenant, Partial<CmsPost>][] = [
      ["version", ten.A, { version: "2027-03-04T09:10:00" }],
      ["status", ten.B, { status: "draft" }],
      ["text", ten.A, { content: "Edited" }],
      ["title", ten.B, { title: "Other" }],
    ];
    for (const [name, t, over] of cases) {
      const { u } = await queuedUndo(t);
      const job = await claim(u, "dispatch");
      const d = await withOrg(pgx.app, t.org, (tx) =>
        beginDispatchWithRead(tx, job, read(over), NOW),
      );
      expect([name, d]).toEqual([
        name,
        { outcome: "stopped", reason: "target_changed_since_evidence" },
      ]);
      const after = await fx.read(u.id);
      expect([name, after.authorizationStatus, after.executionStatus]).toEqual([
        name,
        "INVALIDATED",
        "NOT_STARTED",
      ]);
      expect(await attempts(u.id)).toBe(0);
    }
  });

  it("an undo whose row and snapshot disagree on the version stops as target_changed", async () => {
    const { u } = await queuedUndo(ten.A, { draftVersion: "2027-03-04T09:05:00" });
    const job = await claim(u, "dispatch");
    const d = await withOrg(pgx.app, ten.A.org, (tx) =>
      beginDispatchWithRead(tx, job, read(), NOW),
    );
    expect(d).toEqual({ outcome: "stopped", reason: "target_changed" });
    expect(await attempts(u.id)).toBe(0);
  });

  it("an undo stops before any read unless its stored snapshot, approval and original are its own", async () => {
    let reads = 0;
    const reader = (): Promise<CmsPost> => {
      reads++;
      return Promise.resolve(read());
    };
    const cases: [string, UndoTenant, Parameters<typeof queuedUndo>[1], string][] = [
      ["extra stored key", ten.A, { stored: (x) => ({ ...x, note: "added" }) }, "content_changed"],
      [
        "not an undo's shape",
        ten.B,
        { stored: (x) => ({ ...x, target_state: null }) },
        "content_changed",
      ],
      ["another post", ten.B, { postId: "999" }, "target_changed"],
      ["another original snapshot", ten.A, { originalHash: "e".repeat(64) }, "target_changed"],
    ];
    for (const [name, t, over, reason] of cases) {
      const { u } = await queuedUndo(t, over);
      const job = await claim(u, "dispatch");
      const d = await withOrg(pgx.app, t.org, (tx) =>
        beginDispatch(tx, { readPost: reader }, job, NOW),
      );
      expect([name, d]).toEqual([name, { outcome: "stopped", reason }]);
      expect([name, (await fx.read(u.id)).authorizationStatus]).toEqual([name, "INVALIDATED"]);
      expect(await attempts(u.id)).toBe(0);
    }
    expect(reads).toBe(0);
  });

  it("another org's credential cannot run the job: nothing is written", async () => {
    const { u } = await queuedUndo(ten.A);
    const job = await claim(u, "dispatch");
    await expect(
      withOrg(pgx.app, ten.B.org, (tx) => beginDispatchWithRead(tx, job, read(), NOW)),
    ).rejects.toThrow();
    expect((await fx.read(u.id)).executionStatus).toBe("QUEUED");
    expect(await attempts(u.id)).toBe(0);
  });

  it("a forward publish still records its link", async () => {
    const o = await fx.cmsOriginal(ten.B, "DISPATCHING");
    const job = await claim(o, "dispatch");
    await withOrg(pgx.worker, ten.B.org, (tx) =>
      recordDispatchOutcome(tx, job, 1, { kind: "succeeded", post: read() }, NOW),
    );
    const [ev] = await pgx.admin
      .select()
      .from(actionEvents)
      .where(and(eq(actionEvents.actionId, o.id), eq(actionEvents.toStatus, "SUCCEEDED")));
    expect(ev?.data).toMatchObject({ post_status: "publish", link: read().link });
  });

  it("a matching read: one attempt before the call, the undo's snapshot handed on; the outcome keeps no draft link", async () => {
    for (const t of [ten.A, ten.B]) {
      const { o, u, snapshot } = await queuedUndo(t);
      const job = await claim(u, "dispatch");
      const d = await withOrg(pgx.app, t.org, (tx) => beginDispatchWithRead(tx, job, read(), NOW));
      expect(d).toMatchObject({ outcome: "dispatch", attemptNo: 1, snapshot });
      expect((await fx.read(u.id)).executionStatus).toBe("DISPATCHING");
      const [att] = await pgx.admin
        .select()
        .from(publishAttempts)
        .where(eq(publishAttempts.actionId, u.id));
      expect(att).toMatchObject({ orgId: t.org, postId: o.postId, snapshotHash: u.snapshotHash });
      const draft = read({ status: "draft", version: "2027-03-04T10:01:00" });
      expect(
        await withOrg(pgx.worker, t.org, (tx) =>
          recordDispatchOutcome(
            tx,
            job,
            1,
            { kind: "succeeded", post: { ...draft, link: "https://a.example.com/?p=1&preview=x" } },
            NOW,
          ),
        ),
      ).toBe("recorded");
      const [ev] = await pgx.admin
        .select()
        .from(actionEvents)
        .where(and(eq(actionEvents.actionId, u.id), eq(actionEvents.toStatus, "SUCCEEDED")));
      expect(ev?.data).toEqual({ attempt_no: 1, outcome: "succeeded", post_status: "draft" });
      const verify = await pgx.admin
        .select()
        .from(jobs)
        .where(and(eq(jobs.actionId, u.id), eq(jobs.kind, "verify")));
      expect(verify).toHaveLength(1);
    }
  });

  it("an unknown outcome is settled by a read only: a moved draft with the same text, nothing else", async () => {
    const t = ten.B;
    const { u } = await queuedUndo(t);
    const job = await claim(u, "dispatch");
    await withOrg(pgx.app, t.org, (tx) => beginDispatchWithRead(tx, job, read(), NOW));
    await withOrg(pgx.worker, t.org, (tx) =>
      recordDispatchOutcome(tx, job, 1, { kind: "unknown", reason: "timeout" }, NOW),
    );
    expect((await fx.read(u.id)).executionStatus).toBe("UNKNOWN");
    const reconcile = async (r: CmsPost | null, at: Date) => {
      const j = await claim(u, "reconcile", at);
      return withOrg(pgx.worker, t.org, (tx) => recordReconcile(tx, j, r, at));
    };
    // Still published, a draft at the version found, a draft with other text: not settled.
    let at = NOW;
    for (const r of [
      null,
      read(),
      read({ status: "draft" }),
      read({ status: "draft", version: "2027-03-04T10:01:00", content: "Edited" }),
    ]) {
      expect(await reconcile(r, at)).toBe("retry_scheduled");
      expect((await fx.read(u.id)).executionStatus).toBe("UNKNOWN");
      at = new Date(at.getTime() + 241 * 60_000);
    }
    expect(await reconcile(read({ status: "draft", version: "2027-03-04T10:01:00" }), at)).toBe(
      "succeeded",
    );
    const [ev] = await pgx.admin
      .select()
      .from(actionEvents)
      .where(and(eq(actionEvents.actionId, u.id), eq(actionEvents.toStatus, "SUCCEEDED")));
    expect(ev?.reason).toBe("reconciled_unpublished");
    expect(ev?.data).toEqual({});
    expect(await attempts(u.id)).toBe(1);
  });
});
