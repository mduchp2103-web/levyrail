// REAL POSTGRES. ADR-020 §3.2, §5 tests 27 (second half) and 28, §6 item 2a part iii: the verify
// job of an undo reads the post once and judges it as the undo's own change: a draft, stamped after
// the undo's token (its attempt's start), with the original's text. The same second is unknown; an
// earlier stamp, another status or other text is a fail. The evidence holds no title or text.
// Two tenants with two sites each (rule 16).
import {
  type CmsPost,
  type CmsSiteRef,
  type CmsWriter,
  cmsContentHash,
  cmsUnpublishSnapshot,
} from "@levyrail/contracts";
import { actionSnapshots, claimJobs, type ClaimedJob, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runDispatch } from "../src/index.js";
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

/** The dispatch runs at NOW: the undo's token is NOW, to the second. */
const NOW = new Date(T0.getTime() + 60_000);
const wp = (d: Date) => d.toISOString().slice(0, 19);
const at = (s: number) => wp(new Date(NOW.getTime() + s * 1000));
const VERSION = "2027-03-04T09:00:00";
// Canary text (test 28): none of it, nor its hash, may reach the stored evidence.
const TEXT = { title: "Canary title 7Q", content: "Canary body 9Z" };
const HASH = cmsContentHash(TEXT.title, TEXT.content);

describePg("the verify job of an undo (real Postgres)", () => {
  let pgx: FreshPostgres;
  const fx = undoFixtures(() => pgx);
  const ten = {} as Record<"A" | "B", UndoTenant>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    ten.A = await fx.undoTenant("UvA");
    ten.B = await fx.undoTenant("UvB");
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** An undo with its type's plan (as proposeUndo stores it), dispatched at NOW. */
  const dispatched = async (t: UndoTenant): Promise<Action> => {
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
    const writer: CmsWriter = {
      publishPost: () => Promise.reject(new Error("no publish")),
      unpublishPost: () =>
        Promise.resolve({ kind: "succeeded", post: post({ status: "draft", version: at(30) }) }),
    };
    const reads = [post()];
    const r = await runDispatch(
      {
        db: pgx.app,
        reader: { readPost: () => Promise.resolve(reads.shift() ?? post()) },
        writer,
        now: () => NOW,
      },
      await claim(u, "dispatch", NOW),
    );
    expect(r).toBe("published");
    return u;
  };
  const claim = async (u: Action, kind: ClaimedJob["kind"], when: Date): Promise<ClaimedJob> => {
    const j = (
      await claimJobs(kind === "verify" ? pgx.worker : pgx.app, when, 60, 100, [kind])
    ).find((x) => x.actionId === u.id);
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
  /** Runs the verify job with one read; returns the outcome, the sites read and the stored rows. */
  const verify = async (u: Action, read: CmsPost | Error) => {
    const sites: string[] = [];
    const later = new Date(NOW.getTime() + 120_000);
    const outcome = await runVerify(
      {
        db: pgx.worker,
        reader: {
          readPost: (site: CmsSiteRef, id: string) => {
            sites.push(`${site.id}:${id}`);
            return read instanceof Error ? Promise.reject(read) : Promise.resolve(read);
          },
        },
        now: () => later,
        publicCheck: {} as never,
      },
      await claim(u, "verify", later),
    );
    const rows = await queryRows<{ check: string; result: string; evidence: unknown }>(
      pgx.admin,
      sql`select "check", result, evidence from verification_results where action_id = ${u.id}::uuid`,
    );
    return { outcome, sites, rows, row: await fx.read(u.id) };
  };
  const evidenceOf = (rows: { evidence: unknown }[]) =>
    rows[0]?.evidence as Record<string, unknown>;

  it("test 27: a draft after the token with the original's text is VERIFIED on its one check", async () => {
    for (const t of [ten.A, ten.B]) {
      const u = await dispatched(t);
      const v = await verify(u, post({ postId: u.postId ?? "", status: "draft", version: at(1) }));
      expect(v.outcome).toBe("VERIFIED");
      expect(v.sites).toEqual([`${t.site}:${u.postId}`]);
      expect(v.rows.map((r) => [r.check, r.result])).toEqual([["rest_readback", "pass"]]);
      expect(evidenceOf(v.rows)).toMatchObject({
        post_id: u.postId,
        status: "draft",
        modified_gmt: at(1),
        token_at: NOW.toISOString(),
        checks: { post_id: true, draft: true, content: true, after_token: true },
        failed: null,
        error: null,
      });
      expect(v.row.verificationStatus).toBe("VERIFIED");
    }
  });

  it("test 27: other title or text, still published, or another post is FAILED", async () => {
    const cases: [Partial<CmsPost>, Record<string, boolean>][] = [
      [{ title: "Changed" }, { content: false }],
      [{ content: "Changed body" }, { content: false }],
      [{ status: "publish" }, { draft: false }],
      [{ postId: "999" }, { post_id: false }],
    ];
    for (const [over, checks] of cases) {
      const u = await dispatched(ten.B);
      const v = await verify(
        u,
        post({ postId: u.postId ?? "", status: "draft", version: at(5), ...over }),
      );
      expect(v.outcome).toBe("FAILED");
      expect(v.rows.map((r) => r.result)).toEqual(["fail"]);
      expect(evidenceOf(v.rows)["checks"]).toMatchObject(checks);
      expect(v.row.verificationStatus).toBe("FAILED");
    }
  });

  it("the token's second is unknown; an earlier stamp is a fail; a failed read is unknown", async () => {
    const same = await dispatched(ten.A);
    const s = await verify(
      same,
      post({ postId: same.postId ?? "", status: "draft", version: at(0) }),
    );
    expect([s.outcome, s.rows[0]?.result]).toEqual(["UNKNOWN", "unknown"]);
    expect(evidenceOf(s.rows)).toMatchObject({
      error: "same_second_as_token",
      failed: null,
      checks: { draft: true, content: true, after_token: false },
    });

    const older = await dispatched(ten.A);
    const o = await verify(
      older,
      post({ postId: older.postId ?? "", status: "draft", version: at(-1) }),
    );
    expect([o.outcome, o.rows[0]?.result]).toEqual(["FAILED", "fail"]);
    expect(evidenceOf(o.rows)).toMatchObject({
      failed: "object_older_than_token",
      checks: { after_token: false },
    });

    const lost = await dispatched(ten.B);
    const l = await verify(lost, new Error("secret-looking reader message"));
    expect([l.outcome, l.rows[0]?.result]).toEqual(["UNKNOWN", "unknown"]);
    expect(evidenceOf(l.rows)).toMatchObject({ error: "read_failed" });
    expect(JSON.stringify(l.rows)).not.toContain("secret-looking");

    const bad = await dispatched(ten.B);
    const b = await verify(bad, post({ postId: bad.postId ?? "", status: "draft", version: "x" }));
    expect([b.outcome, evidenceOf(b.rows)["error"]]).toEqual(["UNKNOWN", "incomplete_readback"]);
  });

  it("with nothing to compare (no valid target hash) the check is unknown and nothing is read", async () => {
    const u = await dispatched(ten.B);
    // Tampering as the superuser, with the append-only triggers off for this transaction only.
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update action_snapshots
               set content = jsonb_set(content, '{target_state,content_hash}', '"not-a-hash"')
             where action_id = ${u.id}::uuid`,
      );
    });
    const v = await verify(u, post({ postId: u.postId ?? "", status: "draft", version: at(3) }));
    expect([v.outcome, v.sites]).toEqual(["UNKNOWN", []]);
    expect(evidenceOf(v.rows)).toMatchObject({ error: "no_undo_target" });
  });

  it("test 28: the evidence of an undo holds no title, no text and no content hash", async () => {
    const u = await dispatched(ten.A);
    const v = await verify(u, post({ postId: u.postId ?? "", status: "draft", version: at(2) }));
    expect(v.outcome).toBe("VERIFIED");
    const stored = JSON.stringify(v.rows);
    for (const canary of [TEXT.title, TEXT.content, "Canary", HASH])
      expect(stored).not.toContain(canary);
  });
});
