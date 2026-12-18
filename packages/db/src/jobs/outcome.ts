import {
  type CmsPost,
  type CmsUnpublishSnapshot,
  type CmsWriteResult,
  cmsContentHash,
} from "@levyrail/contracts";
import { and, count, eq, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { actionSnapshots, actions, jobs } from "../schema.js";
import { contentErasedAt } from "../actions/erasure.js";
import { type ClaimRef, lockAction, transition } from "../actions/transitions.js";

/** The job a worker holds (claim_jobs row) — every write below re-asserts it (ADR-001a §2). */
export interface HeldJob extends ClaimRef {
  readonly orgId: string;
  readonly actionId: string;
}

const sys = { kind: "system" } as const;

/** Runs `fn` only while `job` is still this worker's live claim of `kind`; else "claim_lost". */
export async function underClaim<T>(
  db: Db,
  job: HeldJob,
  kind: "dispatch" | "reconcile" | "token_expiry" | "expire",
  now: Date,
  fn: (tx: Db) => Promise<T>,
): Promise<T | "claim_lost"> {
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(
        sql`select assert_job_claim(${job.jobId}::uuid, ${job.claimToken}::uuid, ${kind}, ${job.actionId}::uuid, ${job.orgId}::uuid, ${now.toISOString()}::timestamptz)`,
      );
      return fn(tx);
    });
  } catch (e) {
    for (let x: unknown = e; x instanceof Error; x = x.cause)
      if (x.message.includes("not a live")) return "claim_lost";
    throw e;
  }
}

export const finish = (tx: Db, job: HeldJob) =>
  tx.execute(sql`select finish_job(${job.jobId}::uuid, 'done', ${job.claimToken}::uuid)`);

const enqueue = (tx: Db, job: HeldJob, kind: "verify" | "reconcile", runAfter: Date) =>
  tx.insert(jobs).values({ orgId: job.orgId, kind, actionId: job.actionId, runAfter });

/**
 * T2 of the dispatch (LEV-003 spec §1.1 D4, §2): one execution event with the outcome in `data`,
 * the dispatch job done, and the next job (verify after success, reconcile when unknown). A lost
 * claim writes nothing: claim_jobs has already turned the action UNKNOWN with a reconcile job.
 */
export async function recordDispatchOutcome(
  db: Db,
  job: HeldJob,
  attemptNo: number,
  result: CmsWriteResult,
  now: Date,
): Promise<"recorded" | "claim_lost"> {
  return underClaim(db, job, "dispatch", now, async (tx) => {
    await lockAction(tx, job.actionId);
    const [act] = await tx
      .select({ type: actions.type })
      .from(actions)
      .where(and(eq(actions.orgId, job.orgId), eq(actions.id, job.actionId)));
    const to =
      result.kind === "succeeded" ? "SUCCEEDED" : result.kind === "failed" ? "FAILED" : "UNKNOWN";
    const data =
      result.kind === "succeeded"
        ? {
            attempt_no: attemptNo,
            outcome: "succeeded",
            post_status: result.post.status,
            // An undo leaves a draft: its link may be a preview, and is not kept (ADR-020 §3.2).
            ...(act?.type === "cms.publish_post" ? { link: result.post.link } : {}),
          }
        : result.kind === "failed"
          ? {
              attempt_no: attemptNo,
              outcome: "failed",
              error_class: result.errorClass,
              http_status: result.httpStatus,
            }
          : { attempt_no: attemptNo, outcome: "unknown", reason: result.reason };
    await transition(
      tx,
      job.orgId,
      job.actionId,
      "execution",
      "DISPATCHING",
      to,
      sys,
      "dispatch",
      now,
      null,
      data,
    );
    await finish(tx, job);
    if (result.kind === "succeeded") await enqueue(tx, job, "verify", now);
    if (result.kind === "unknown") await enqueue(tx, job, "reconcile", now);
    return "recorded" as const;
  });
}

/**
 * Delays of the re-reads after the first reconcile (ADR-001c §1): the first runs at once, then
 * at most five more, each this many minutes after the previous one finished.
 */
export const RECONCILE_BACKOFF_MINUTES = [1, 5, 15, 60, 240] as const;

export type ReconcileResult = "succeeded" | "retry_scheduled" | "manual_check" | "not_unknown";

/**
 * R2 of the reconcile job (LEV-003 spec §1.2): only a read-back that is published with the
 * snapshot's content concludes SUCCEEDED. Anything else — the untouched draft included, because
 * a timed-out write may still land — keeps UNKNOWN and schedules the next read, up to five; then
 * nothing is scheduled and the receipt shows "manual check". Never FAILED (migration 0014).
 */
export async function recordReconcile(
  db: Db,
  job: HeldJob,
  read: CmsPost | null,
  now: Date,
): Promise<ReconcileResult | "claim_lost"> {
  return underClaim(db, job, "reconcile", now, async (tx) => {
    await lockAction(tx, job.actionId);
    const [a] = await tx
      .select({
        exec: actions.executionStatus,
        type: actions.type,
        snap: actionSnapshots.content,
      })
      .from(actions)
      .innerJoin(actionSnapshots, eq(actionSnapshots.actionId, actions.id))
      .where(and(eq(actions.orgId, job.orgId), eq(actions.id, job.actionId)));
    if (a?.exec !== "UNKNOWN") {
      await finish(tx, job);
      return "not_unknown" as const;
    }
    // Erased content is not compared with the outside (ADR-010 §2.4 point 1): the outcome stays
    // UNKNOWN for a person to settle, and nothing more is scheduled.
    if ((await contentErasedAt(tx, job.orgId)) !== null) {
      await finish(tx, job);
      return "manual_check" as const;
    }
    // The same discriminator as the dispatch: the action's type (its snapshot was checked there).
    const undo = a.type === "cms.unpublish_post";
    if (undo && read !== null && unpublished(a.snap as CmsUnpublishSnapshot, read)) {
      // A draft carries no public link; nothing of the read is kept on the event.
      await transition(
        tx,
        job.orgId,
        job.actionId,
        "execution",
        "UNKNOWN",
        "SUCCEEDED",
        sys,
        "reconcile",
        now,
        "reconciled_unpublished",
      );
      await finish(tx, job);
      await enqueue(tx, job, "verify", now);
      return "succeeded" as const;
    }
    const snap = a.snap as { title: string; content: string };
    if (
      !undo &&
      read !== null &&
      read.status === "publish" &&
      cmsContentHash(read.title, read.content) === cmsContentHash(snap.title, snap.content)
    ) {
      await transition(
        tx,
        job.orgId,
        job.actionId,
        "execution",
        "UNKNOWN",
        "SUCCEEDED",
        sys,
        "reconcile",
        now,
        "reconciled_published",
        { link: read.link },
      );
      await finish(tx, job);
      await enqueue(tx, job, "verify", now);
      return "succeeded" as const;
    }
    await finish(tx, job);
    const [{ n } = { n: 0 }] = await tx
      .select({ n: count() })
      .from(jobs)
      .where(and(eq(jobs.actionId, job.actionId), eq(jobs.kind, "reconcile")));
    // n counts the reconcile jobs of this action so far, this one included.
    const wait = RECONCILE_BACKOFF_MINUTES[n - 1];
    if (wait === undefined) return "manual_check" as const;
    await enqueue(tx, job, "reconcile", new Date(now.getTime() + wait * 60_000));
    return "retry_scheduled" as const;
  });
}

/**
 * An undo's write is read as landed (ADR-020 §3.2): the post is a draft with the text the undo
 * found, at a version other than the one it found (a write moves `modified_gmt`). The read-back
 * then verifies it against the undo's token; this only ends UNKNOWN.
 */
function unpublished(u: CmsUnpublishSnapshot, read: CmsPost): boolean {
  return (
    read.status === "draft" &&
    // The same second as the evidence never settles: UNKNOWN stays for a person (the safe side).
    read.version !== u.target_state.modified_gmt &&
    cmsContentHash(read.title, read.content) === u.target_state.content_hash
  );
}
