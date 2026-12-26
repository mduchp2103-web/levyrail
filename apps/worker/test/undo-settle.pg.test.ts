// REAL POSTGRES. F14-28 (R6 audit): an undo whose write lands in the same second as its recorded
// attempt was shown as unknown (and as failed when our clock ran ahead), because the read-back
// needs the post's `modified_gmt` (whole seconds, the site's clock) later than the attempt's
// start. The worker now waits UNDO_SETTLE_MS between the attempt and the write. Here the site's
// clock is ours (a virtual one the wait moves on): the read-back passes. Two tenants with two sites
// each (rule 16).
import {
  type CmsPost,
  type CmsSiteRef,
  type CmsUnpublishRequest,
  type CmsWriter,
  cmsContentHash,
  cmsUnpublishSnapshot,
} from "@levyrail/contracts";
import { type ClaimedJob, actionSnapshots, claimJobs, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { UNDO_SETTLE_MS, runDispatch } from "../src/index.js";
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

const VERSION = "2027-03-04T09:00:00";
const TEXT = { title: "Title", content: "Body" };
const HASH = cmsContentHash(TEXT.title, TEXT.content);
/** The site's `modified_gmt` of a moment: whole seconds, no zone. */
const gmt = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19);

describePg("F14-28: an undo's write lands after the second of its attempt (real Postgres)", () => {
  let pgx: FreshPostgres;
  const fx = undoFixtures(() => pgx);
  const ten = {} as Record<"A" | "B", UndoTenant>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    ten.A = await fx.undoTenant("UsA");
    ten.B = await fx.undoTenant("UsB");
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
  const claim = async (u: Action, kind: ClaimedJob["kind"], at: Date): Promise<ClaimedJob> => {
    const j = (await claimJobs(pgx.app, at, 60, 100, [kind])).find((x) => x.actionId === u.id);
    if (j === undefined) throw new Error(`no ${kind} job for the undo`);
    return j;
  };
  /** A site whose clock is `clock`: the undo's write stamps the post with it. */
  const site = (clock: { ms: number }) => {
    let written: CmsPost | null = null;
    const original: CmsPost = {
      postId: "",
      status: "publish",
      version: VERSION,
      ...TEXT,
      link: "https://a.example.com/published/1/",
    };
    const writer: CmsWriter = {
      publishPost: () => Promise.reject(new Error("no publish in an undo")),
      unpublishPost: (_site: CmsSiteRef, request: CmsUnpublishRequest) => {
        written = { ...original, postId: request.postId, status: "draft", version: gmt(clock.ms) };
        return Promise.resolve({ kind: "succeeded" as const, post: written });
      },
    };
    return {
      writer,
      reader: {
        readPost: (_site: CmsSiteRef, postId: string) =>
          Promise.resolve({ ...(written ?? original), postId }),
      },
    };
  };

  it("same clocks: the undo writes after the settle wait and its read-back passes, in both orgs", async () => {
    for (const t of [ten.A, ten.B]) {
      // Mid-second, as a real attempt mostly is.
      const clock = { ms: T0.getTime() + 60_500 };
      const s = site(clock);
      const waits: number[] = [];
      const deps = {
        db: pgx.app,
        reader: s.reader,
        writer: s.writer,
        now: () => new Date(clock.ms),
        settle: (ms: number) => {
          waits.push(ms);
          clock.ms += ms;
          return Promise.resolve();
        },
      };
      const u = await queuedUndo(t);
      expect(await runDispatch(deps, await claim(u, "dispatch", new Date(clock.ms)))).toBe(
        "published",
      );
      expect(waits).toEqual([UNDO_SETTLE_MS]);
      await runVerify(
        { ...deps, db: pgx.worker, publicCheck: {} as never },
        await claim(u, "verify", new Date(clock.ms)),
      );
      // The read-back of the undo passes: the stamp is after the attempt's second.
      const rows = await queryRows<{ result: string; after: boolean }>(
        pgx.admin,
        sql`select result, (evidence->'checks'->>'after_token')::boolean as after
              from verification_results
             where action_id = ${u.id}::uuid and org_id = ${t.org}::uuid and "check" = 'rest_readback'`,
      );
      expect(rows).toEqual([{ result: "pass", after: true }]);
    }
  });
});
