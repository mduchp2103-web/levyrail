// REAL POSTGRES. ADR-020 §3.2, §5 test 27, §6 item 2a: the worker runs the undo of a published
// post through its adapter. One `status: draft` write after a read that finds the post as the
// original's evidence left it; a moved post stops it with no write; an unknown outcome is settled
// by a read only. Two tenants with two sites each (rule 16).
import {
  type CmsPost,
  type CmsSiteRef,
  type CmsUnpublishRequest,
  type CmsWriteResult,
  type CmsWriter,
  cmsContentHash,
  cmsUnpublishSnapshot,
} from "@levyrail/contracts";
import { actionSnapshots, claimJobs, type ClaimedJob, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runDispatch, runReconcile } from "../src/index.js";
import { runVerify } from "../src/verify/index.js";
import { T0, authorize, queue } from "../../../packages/db/test/action-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import {
  type Action,
  HOUR,
  type UndoTenant,
  undoFixtures,
} from "../../../packages/db/test/undo-fixtures.js";

const NOW = new Date(T0.getTime() + 60_000);
const VERSION = "2027-03-04T09:00:00";
const TEXT = { title: "Title", content: "Body" };
const HASH = cmsContentHash(TEXT.title, TEXT.content);

describePg("the worker runs an undo (real Postgres)", () => {
  let pgx: FreshPostgres;
  const fx = undoFixtures(() => pgx);
  const ten = {} as Record<"A" | "B", UndoTenant>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    ten.A = await fx.undoTenant("UwA");
    ten.B = await fx.undoTenant("UwB");
  });
  afterAll(async () => {
    await pgx.close();
  });

  const queuedUndo = async (t: UndoTenant) => {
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
    const u = await fx.cmsUndo(t, o, { snapshotHash: hash, draftVersion: VERSION });
    await withOrg(pgx.app, t.org, async (tx) => {
      await tx.insert(actionSnapshots).values({
        orgId: t.org,
        actionId: u.id,
        schemaVersion: snapshot.schema,
        content: snapshot,
        hash,
      });
      await authorize(tx, t, u);
      await queue(tx, t, u);
    });
    return u;
  };
  const claim = async (u: Action, kind: ClaimedJob["kind"], at = NOW): Promise<ClaimedJob> => {
    const j = (await claimJobs(pgx.app, at, 60, 100, [kind])).find((x) => x.actionId === u.id);
    if (j === undefined) throw new Error(`no ${kind} job for the undo`);
    return j;
  };
  const post = (over: Partial<CmsPost> = {}): CmsPost => ({
    postId: "1",
    status: "publish",
    version: VERSION,
    ...TEXT,
    link: "https://a.example.com/published/1/",
    ...over,
  });
  /** A CMS that answers `reads` in turn and records every write. */
  const cms = (reads: CmsPost[], result?: CmsWriteResult, withUnpublish = true) => {
    const unpublishes: { site: CmsSiteRef; request: CmsUnpublishRequest }[] = [];
    let publishes = 0;
    const writer: CmsWriter = {
      publishPost: () => {
        publishes++;
        return Promise.resolve({ kind: "failed", errorClass: "never", httpStatus: null });
      },
      ...(withUnpublish
        ? {
            unpublishPost: (site: CmsSiteRef, request: CmsUnpublishRequest) => {
              unpublishes.push({ site, request });
              return Promise.resolve(
                result ?? {
                  kind: "succeeded" as const,
                  post: post({ status: "draft", version: "2027-03-04T10:01:00" }),
                },
              );
            },
          }
        : {}),
    };
    return {
      unpublishes,
      publishes: () => publishes,
      reader: {
        readPost: () => {
          const next = reads.shift();
          return next === undefined ? Promise.reject(new Error("no read")) : Promise.resolve(next);
        },
      },
      writer,
    };
  };
  const deps = (c: ReturnType<typeof cms>, at = NOW) => ({
    db: pgx.app,
    reader: c.reader,
    writer: c.writer,
    now: () => at,
  });

  it("test 27: one status-only write after a matching read, to the undo's own site", async () => {
    for (const t of [ten.A, ten.B]) {
      const u = await queuedUndo(t);
      const c = cms([post()]);
      expect(await runDispatch(deps(c), await claim(u, "dispatch"))).toBe("published");
      expect(c.unpublishes).toHaveLength(1);
      expect(c.unpublishes[0]?.request).toEqual({ postId: u.postId });
      expect(c.unpublishes[0]?.site.id).toBe(t.site);
      expect(c.publishes()).toBe(0);
      expect((await fx.read(u.id)).executionStatus).toBe("SUCCEEDED");
    }
  });

  it("test 27: a post moved since the evidence stops the undo with no write", async () => {
    const u = await queuedUndo(ten.B);
    const c = cms([post({ version: "2027-03-04T09:30:00" })]);
    expect(await runDispatch(deps(c), await claim(u, "dispatch"))).toBe("stopped");
    expect([c.unpublishes.length, c.publishes()]).toEqual([0, 0]);
    expect((await fx.read(u.id)).authorizationStatus).toBe("INVALIDATED");
  });

  it("a post already a draft, or with other text at the same version, stops with no write", async () => {
    for (const moved of [post({ status: "draft" }), post({ content: "Edited" })]) {
      const u = await queuedUndo(ten.A);
      const c = cms([moved]);
      expect(await runDispatch(deps(c), await claim(u, "dispatch"))).toBe("stopped");
      expect([c.unpublishes.length, c.publishes()]).toEqual([0, 0]);
      expect((await fx.read(u.id)).authorizationStatus).toBe("INVALIDATED");
    }
  });

  it("the verify job of an undo is judged as an undo: no read is unknown, never the publish judgement", async () => {
    const u = await queuedUndo(ten.B);
    const c = cms([post()]);
    expect(await runDispatch(deps(c), await claim(u, "dispatch"))).toBe("published");
    const v = await runVerify(
      { ...deps(cms([])), db: pgx.worker, publicCheck: {} as never },
      await claim(u, "verify"),
    );
    expect(v).toBe("UNKNOWN");
    const rows = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from verification_results where action_id = ${u.id}::uuid and result = 'unknown'`,
    );
    expect(rows[0]?.n).toBe(1);
  });

  it("an unknown write is not sent again; a read of the moved draft settles it", async () => {
    const t = ten.A;
    const u = await queuedUndo(t);
    const c = cms([post(), post({ status: "draft", version: "2027-03-04T10:01:00" })], {
      kind: "unknown",
      reason: "timeout",
    });
    expect(await runDispatch(deps(c), await claim(u, "dispatch"))).toBe("unknown");
    expect((await fx.read(u.id)).executionStatus).toBe("UNKNOWN");
    expect(await runReconcile(deps(c), await claim(u, "reconcile"))).toBe("succeeded");
    expect(c.unpublishes).toHaveLength(1);
    expect((await fx.read(u.id)).executionStatus).toBe("SUCCEEDED");
  });

  it("a writer with no unpublish sends nothing: the undo fails as not sent", async () => {
    const u = await queuedUndo(ten.B);
    const c = cms([post()], undefined, false);
    expect(await runDispatch(deps(c), await claim(u, "dispatch"))).toBe("failed");
    expect([c.unpublishes.length, c.publishes()]).toEqual([0, 0]);
    expect((await fx.read(u.id)).executionStatus).toBe("FAILED");
  });
});
