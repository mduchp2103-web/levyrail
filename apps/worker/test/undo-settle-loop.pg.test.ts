// REAL POSTGRES, real runLoop. F16-49: the settle wait of an undo (F14-28) does not hold back the
// other jobs of the batch, whichever org they belong to. The wait is held open by hand: while the
// undos of org A wait, org B's undo is read and its attempt recorded; nothing is written before its
// wait ends, and then each undo is written exactly once (hard rule 5). A stop during the wait still
// ends every recorded attempt. Two tenants with two sites each (rule 16).
import {
  type CmsPost,
  type CmsSiteRef,
  type CmsUnpublishRequest,
  type CmsWriter,
  cmsContentHash,
  cmsUnpublishSnapshot,
} from "@levyrail/contracts";
import { actionSnapshots, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { UNDO_SETTLE_MS, runLoop } from "../src/index.js";
import { T0, authorize, queue } from "../../../packages/db/test/action-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { HOUR, type UndoTenant, undoFixtures } from "../../../packages/db/test/undo-fixtures.js";

const NOW = new Date(T0.getTime() + 60_000);
const VERSION = "2027-03-04T09:00:00";
const TEXT = { title: "Title", content: "Body" };
const HASH = cmsContentHash(TEXT.title, TEXT.content);

describePg("F16-49: an undo's settle wait leaves the loop free (real Postgres)", () => {
  let pgx: FreshPostgres;
  const fx = undoFixtures(() => pgx);
  const ten = {} as Record<"A" | "B", UndoTenant>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    ten.A = await fx.undoTenant("UlA");
    ten.B = await fx.undoTenant("UlB");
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
    return u.id;
  };
  const status = async (id: string) =>
    (
      await queryRows<{ exec: string }>(
        pgx.admin,
        sql`select execution_status as exec from actions where id = ${id}::uuid`,
      )
    )[0]?.exec;

  /** Runs the loop over what is queued; every settle wait stays open until `release`. */
  const start = (writeFails = false) => {
    const writes: CmsUnpublishRequest[] = [];
    const waits: number[] = [];
    const open: (() => void)[] = [];
    const writer: CmsWriter = {
      publishPost: () => Promise.reject(new Error("no publish in an undo")),
      unpublishPost: (_site: CmsSiteRef, request: CmsUnpublishRequest) => {
        writes.push(request);
        if (writeFails) return Promise.reject(new Error("connection reset"));
        const post: CmsPost = {
          postId: request.postId,
          status: "draft",
          version: "2027-03-04T10:01:00",
          ...TEXT,
          link: "https://a.example.com/published/1/",
        };
        return Promise.resolve({ kind: "succeeded" as const, post });
      },
    };
    const stop = new AbortController();
    const ended = runLoop(
      {
        db: pgx.app,
        writer,
        reader: {
          readPost: (_site: CmsSiteRef, postId: string) =>
            Promise.resolve({
              postId,
              status: "publish",
              version: VERSION,
              ...TEXT,
              link: "https://a.example.com/published/1/",
            }),
        },
        now: () => NOW,
        settle: (ms) => {
          waits.push(ms);
          return new Promise<void>((r) => open.push(r));
        },
      },
      { leaseSeconds: 60, pollMs: 5, batch: 10 },
      stop.signal,
    );
    return {
      writes,
      waits,
      stop,
      ended,
      release: () => {
        for (const r of open.splice(0)) r();
      },
    };
  };

  it("while two undos of A wait, B's undo is read and its attempt recorded; each is then written once", async () => {
    const ids = [await queuedUndo(ten.A), await queuedUndo(ten.A), await queuedUndo(ten.B)];
    const run = start();
    await expect.poll(() => run.waits.length, { timeout: 3_000 }).toBe(3);
    expect(run.waits).toEqual([UNDO_SETTLE_MS, UNDO_SETTLE_MS, UNDO_SETTLE_MS]);
    // The attempts are recorded and nothing is written yet.
    expect(await Promise.all(ids.map(status))).toEqual([
      "DISPATCHING",
      "DISPATCHING",
      "DISPATCHING",
    ]);
    expect(run.writes).toEqual([]);
    run.release();
    await expect.poll(() => run.writes.length, { timeout: 3_000 }).toBe(3);
    run.stop.abort();
    await run.ended;
    expect(run.writes).toHaveLength(3);
    expect(await Promise.all(ids.map(status))).toEqual(["SUCCEEDED", "SUCCEEDED", "SUCCEEDED"]);
  });

  it("a stop during the wait: the loop ends only after every recorded attempt has its one write and its outcome", async () => {
    const ids = [await queuedUndo(ten.A), await queuedUndo(ten.B)];
    const run = start();
    await expect.poll(() => run.waits.length, { timeout: 3_000 }).toBe(2);
    run.stop.abort();
    let over = false;
    void run.ended.then(() => (over = true));
    await new Promise((r) => setTimeout(r, 50));
    expect(over).toBe(false);
    run.release();
    await run.ended;
    expect(run.writes).toHaveLength(2);
    expect(await Promise.all(ids.map(status))).toEqual(["SUCCEEDED", "SUCCEEDED"]);
  });

  it("a claim that ended during the wait writes nothing", async () => {
    const [a, b] = [await queuedUndo(ten.A), await queuedUndo(ten.B)];
    const run = start();
    await expect.poll(() => run.waits.length, { timeout: 3_000 }).toBe(2);
    // Another worker's claim now stands in its place (the guard of `jobs` is stepped over).
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update jobs set claim_token = gen_random_uuid() where action_id = ${a}::uuid and kind = 'dispatch'`,
      );
    });
    run.stop.abort();
    run.release();
    await run.ended;
    expect(run.writes).toHaveLength(1);
    expect(await status(a)).toBe("DISPATCHING");
    expect(await status(b)).toBe("SUCCEEDED");
  });

  it("a write that throws after the wait is UNKNOWN, written once and never again", async () => {
    // The lost claim of the case above is still leased: nothing of it is claimed here.
    const ids = [await queuedUndo(ten.A), await queuedUndo(ten.B)];
    const run = start(true);
    await expect.poll(() => run.waits.length, { timeout: 3_000 }).toBe(2);
    run.release();
    await expect.poll(() => run.writes.length, { timeout: 3_000 }).toBe(2);
    await new Promise((r) => setTimeout(r, 50));
    run.stop.abort();
    await run.ended;
    expect(run.writes).toHaveLength(2);
    expect(await Promise.all(ids.map(status))).toEqual(["UNKNOWN", "UNKNOWN"]);
  });
});
