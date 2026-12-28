// REAL POSTGRES. ADR-020 §2.7 and §3.2, spec §3.2 rule 13: the receipt of an undo of a WordPress
// post (`cms.unpublish_post`) at every state it passes through, as the worker writes them. It plans
// the read-back alone and shows what that read saw. Before this, every read of such a receipt
// failed its own contract. Two tenants with two sites each (rule 16).
import {
  type CmsPost,
  type CmsWriter,
  cmsContentHash,
  cmsUnpublishSnapshot,
} from "@levyrail/contracts";
import { ActionReceiptV1 } from "@levyrail/contracts/api";
import { actionSnapshots, claimJobs, type ClaimedJob, decideApproval, withOrg } from "@levyrail/db";
import { buildReceipt, verificationItem } from "@levyrail/receipt";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runDispatch } from "../src/index.js";
import { runVerify } from "../src/verify/index.js";
import { T0 } from "../../../packages/db/test/action-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import {
  type Action,
  HOUR,
  type UndoTenant,
  undoFixtures,
} from "../../../packages/db/test/undo-fixtures.js";

/** The dispatch runs at NOW: the undo's token is NOW, to the second. */
const NOW = new Date(T0.getTime() + 60_000);
const LATER = new Date(NOW.getTime() + 120_000);
const at = (s: number) => new Date(NOW.getTime() + s * 1000).toISOString().slice(0, 19);
const VERSION = "2027-03-04T09:00:00";
const TEXT = { title: "Canary title 7Q", content: "Canary body 9Z" };
const HASH = cmsContentHash(TEXT.title, TEXT.content);

describePg("the receipt of an undo (real Postgres)", () => {
  let pgx: FreshPostgres;
  const fx = undoFixtures(() => pgx);
  const ten = {} as Record<"A" | "B", UndoTenant>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    ten.A = await fx.undoTenant("UrA");
    ten.B = await fx.undoTenant("UrB");
  });
  afterAll(async () => {
    await pgx.close();
  });

  const post = (over: Partial<CmsPost> = {}): CmsPost => ({
    postId: "1",
    status: "publish",
    version: VERSION,
    ...TEXT,
    link: "https://a.example.com/published/1/",
    ...over,
  });
  const claim = async (u: Action, kind: ClaimedJob["kind"], when: Date): Promise<ClaimedJob> => {
    const j = (
      await claimJobs(kind === "verify" ? pgx.worker : pgx.app, when, 60, 100, [kind])
    ).find((x) => x.actionId === u.id);
    if (j === undefined) throw new Error(`no ${kind} job for the undo`);
    return j;
  };
  /** An undo as `proposeUndo` stores it: its snapshot and its type's plan. */
  const proposed = async (t: UndoTenant): Promise<{ u: Action }> => {
    const o = await fx.cmsOriginal(t, "SUCCEEDED");
    const { snapshot, hash } = cmsUnpublishSnapshot({
      org_id: t.org,
      agent_id: o.agentId,
      site_id: o.siteId ?? "",
      post_id: o.postId ?? "",
      undoes_action_id: o.id,
      original_snapshot_hash: o.snapshotHash,
      target_state: { status: "publish", modified_gmt: VERSION, content_hash: HASH },
      summary: null,
      expires_at: new Date(T0.getTime() + HOUR).toISOString(),
    });
    const u = await fx.cmsUndo(t, o, {
      snapshotHash: hash,
      draftVersion: VERSION,
      plannedChecks: ["rest_readback"],
    });
    await withOrg(pgx.app, t.org, (tx) =>
      tx.insert(actionSnapshots).values({
        orgId: t.org,
        actionId: u.id,
        schemaVersion: snapshot.schema,
        content: snapshot,
        hash,
      }),
    );
    return { u };
  };
  const approved = async (t: UndoTenant) => {
    const p = await proposed(t);
    // the product's own decision: it writes the events the receipt replays, and the job
    await withOrg(pgx.app, t.org, (tx) =>
      decideApproval(
        tx,
        { orgId: t.org, userId: t.user },
        p.u.id,
        { decision: "approve", snapshotHash: p.u.snapshotHash },
        T0,
      ),
    );
    return p;
  };
  const dispatched = async (t: UndoTenant) => {
    const p = await approved(t);
    const writer: CmsWriter = {
      publishPost: () => Promise.reject(new Error("no publish")),
      unpublishPost: () =>
        Promise.resolve({ kind: "succeeded", post: post({ status: "draft", version: at(30) }) }),
    };
    const r = await runDispatch(
      { db: pgx.app, reader: { readPost: () => Promise.resolve(post()) }, writer, now: () => NOW },
      await claim(p.u, "dispatch", NOW),
    );
    expect(r).toBe("published");
    return p;
  };
  const verified = async (t: UndoTenant, read: Partial<CmsPost> | Error) => {
    const p = await dispatched(t);
    const outcome = await runVerify(
      {
        db: pgx.worker,
        reader: {
          readPost: () =>
            read instanceof Error
              ? Promise.reject(read)
              : Promise.resolve(post({ postId: p.u.postId ?? "", ...read })),
        },
        now: () => LATER,
        publicCheck: {} as never,
      },
      await claim(p.u, "verify", LATER),
    );
    return { ...p, outcome };
  };
  /** The receipt as the API builds it, read back through its contract. */
  const receiptOf = async (t: UndoTenant, id: string) =>
    ActionReceiptV1.parse(
      await withOrg(pgx.app, t.org, (tx) => buildReceipt(tx, t.org, id, "USD")),
    );

  it("is readable while the undo waits, after its approval and after its dispatch", async () => {
    for (const t of [ten.A, ten.B]) {
      for (const [step, authorization, execution] of [
        [proposed, "PENDING", "NOT_STARTED"],
        [approved, "AUTHORIZED", "QUEUED"],
        [dispatched, "AUTHORIZED", "SUCCEEDED"],
      ] as const) {
        const { u } = await step(t);
        const r = await receiptOf(t, u.id);
        expect(r).toMatchObject({
          type: "cms.unpublish_post",
          target: { kind: "cms_post", site_id: t.site, post_id: u.postId },
          authorization: { status: authorization },
          execution: { status: execution },
          verification: {
            status: "NOT_CHECKED",
            planned_checks: ["rest_readback"],
            results: [],
          },
        });
      }
    }
  });

  it("shows the read that verified it: a draft, changed after the attempt, no text and no hash", async () => {
    for (const t of [ten.A, ten.B]) {
      const { u, outcome } = await verified(t, { status: "draft", version: at(1) });
      expect(outcome).toBe("VERIFIED");
      const r = await receiptOf(t, u.id);
      expect(r).toMatchObject({ evidence_level: "verified" });
      expect(r.verification.status).toBe("VERIFIED");
      expect(r.verification.results).toHaveLength(1);
      expect(r.verification.results[0]).toMatchObject({
        check: "rest_readback",
        result: "pass",
        evidence: {
          post_id: u.postId,
          status: "draft",
          modified_gmt: at(1),
          token_at: NOW.toISOString(),
          checks: { post_id: true, draft: true, content: true, after_token: true },
          error: null,
        },
      });
      expect(JSON.stringify(r.verification)).not.toMatch(/Canary/);
      expect(JSON.stringify(r.verification)).not.toContain(HASH);
    }
  });

  it("shows a read that did not: still published, the attempt's own second, or no answer", async () => {
    const t = ten.A;
    const live = await verified(t, { version: at(1) });
    expect(live.outcome).toBe("FAILED");
    expect((await receiptOf(t, live.u.id)).verification.results[0]).toMatchObject({
      result: "fail",
      evidence: { status: "publish", checks: { draft: false, after_token: true }, error: null },
    });
    const same = await verified(t, { status: "draft", version: at(0) });
    expect(same.outcome).toBe("UNKNOWN");
    expect((await receiptOf(t, same.u.id)).verification.results[0]).toMatchObject({
      result: "unknown",
      evidence: { checks: { after_token: false }, error: "same_second_as_token" },
    });
    const down = await verified(t, new Error("down"));
    expect(down.outcome).toBe("UNKNOWN");
    expect((await receiptOf(t, down.u.id)).verification.results[0]).toMatchObject({
      result: "unknown",
      evidence: { checks: null, error: "read_failed" },
    });
    const older = await verified(t, { status: "draft", version: at(-5) });
    expect(older.outcome).toBe("FAILED");
    expect((await receiptOf(t, older.u.id)).verification.results[0]).toMatchObject({
      result: "fail",
      evidence: { checks: { draft: true, after_token: false }, failed: "object_older_than_token" },
    });
  });

  it("shows that nothing could be compared, as the worker stores it without a token", async () => {
    // Dispatch refuses an undo without the original's hash, so no row reaches this end today; the
    // worker has the branch, and its evidence must be readable all the same.
    const t = ten.B;
    const down = await verified(t, new Error("down"));
    const r = await receiptOf(t, down.u.id);
    const [row] = r.verification.results;
    const stored = { post_id: down.u.postId, fetched_at: at(1) + "Z", error: "no_undo_target" };
    const results = verificationItem(
      {
        id: row?.result_id ?? "",
        check: "rest_readback",
        result: "unknown",
        evidence: stored,
        addressClass: null,
      },
      row?.checked_at ?? "",
      true,
    );
    const read = ActionReceiptV1.parse({ ...r, verification: { ...r.verification, results } });
    expect(read.verification.results[0]).toMatchObject({
      result: "unknown",
      evidence: { status: null, token_at: null, checks: null, error: "no_undo_target" },
    });
  });
});
