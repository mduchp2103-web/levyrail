import { type CmsReader, cmsPublishSnapshot } from "@levyrail/contracts";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { actionSnapshots, actions, approvals, cmsSites, publishAttempts } from "../schema.js";
import { lockAction, stopBeforeDispatch, transition } from "./transitions.js";

export interface ClaimedJob {
  readonly jobId: string;
  readonly orgId: string;
  readonly kind: "dispatch" | "reconcile" | "verify";
  readonly actionId: string;
  readonly claims: number;
}

/**
 * Claims due jobs (SKIP LOCKED, lease). A dispatch job whose lease ran out comes back as a
 * read-only `reconcile` job, never as a second dispatch (ADR-001 §6). Runs without org context.
 */
export async function claimJobs(
  db: Db,
  now: Date,
  leaseSeconds: number,
  limit = 10,
): Promise<ClaimedJob[]> {
  const r: unknown = await db.execute(
    sql`select job_id, org_id, kind, action_id, claims from claim_jobs(${limit}, ${now.toISOString()}::timestamptz, ${leaseSeconds})`,
  );
  return (
    r as {
      rows: {
        job_id: string;
        org_id: string;
        kind: ClaimedJob["kind"];
        action_id: string;
        claims: number;
      }[];
    }
  ).rows.map((x) => ({
    jobId: x.job_id,
    orgId: x.org_id,
    kind: x.kind,
    actionId: x.action_id,
    claims: x.claims,
  }));
}

export async function finishJob(
  db: Db,
  jobId: string,
  status: "done" | "cancelled",
): Promise<boolean> {
  const r: unknown = await db.execute(sql`select finish_job(${jobId}::uuid, ${status}) as ok`);
  return (r as { rows: { ok: boolean }[] }).rows[0]?.ok === true;
}

export type DispatchDecision =
  | {
      readonly outcome: "dispatch";
      readonly attemptId: string;
      readonly attemptNo: number;
      readonly snapshot: Record<string, unknown>;
    }
  | { readonly outcome: "stopped"; readonly reason: string }
  | { readonly outcome: "skipped"; readonly reason: string };

/**
 * The last check before the CMS call (blueprint §3 step 5, ADR-001 §6–§7), in one transaction:
 * authorization, expiry, approval on the same snapshot hash, and a fresh read of the draft
 * (still a draft, same version). Any difference → INVALIDATED (or EXPIRED) and no attempt.
 * Otherwise execution → DISPATCHING and the attempt row are written BEFORE the caller talks to
 * the CMS. Run inside `withOrg(db, job.orgId, …)`.
 */
export async function beginDispatch(
  db: Db,
  cms: CmsReader,
  job: Pick<ClaimedJob, "jobId" | "orgId" | "actionId">,
  now: Date,
): Promise<DispatchDecision> {
  const sys = { kind: "system" } as const;
  return db.transaction(async (tx) => {
    await lockAction(tx, job.actionId);
    const [a] = await tx
      .select()
      .from(actions)
      .where(and(eq(actions.orgId, job.orgId), eq(actions.id, job.actionId)));
    if (a === undefined) return { outcome: "skipped", reason: "action not found in this org" };
    if (a.authorizationStatus !== "AUTHORIZED" || a.executionStatus !== "QUEUED") {
      await finishJob(tx, job.jobId, "cancelled");
      return {
        outcome: "skipped",
        reason: `action is ${a.authorizationStatus}/${a.executionStatus}`,
      };
    }
    const stop = async (to: "EXPIRED" | "INVALIDATED", reason: string) => {
      await stopBeforeDispatch(tx, a.orgId, a.id, to, sys, "dispatch_check", now, reason);
      return { outcome: "stopped", reason } as const;
    };
    if (a.expiresAt.getTime() <= now.getTime())
      return stop("EXPIRED", "approval offer expired before dispatch");
    const [ap] = await tx.select().from(approvals).where(eq(approvals.actionId, a.id));
    const [snap] = await tx
      .select()
      .from(actionSnapshots)
      .where(eq(actionSnapshots.actionId, a.id));
    const [site] = await tx.select().from(cmsSites).where(eq(cmsSites.id, a.siteId));
    if (ap?.decision !== "approve" || snap === undefined || site === undefined)
      return stop("INVALIDATED", "approval or snapshot missing");
    const content = snap.content as {
      title: string;
      content: string;
      agent_id: string;
      post_id: string;
      site_id: string;
      draft_version: string;
      expires_at: string;
    };
    // Recompute the hash from the stored snapshot: it must be what was approved.
    const { hash } = cmsPublishSnapshot({
      org_id: a.orgId,
      agent_id: content.agent_id,
      site_id: content.site_id,
      post_id: content.post_id,
      draft_version: content.draft_version,
      title: content.title,
      content: content.content,
      expires_at: content.expires_at,
    });
    if (hash !== ap.snapshotHash || hash !== a.snapshotHash)
      return stop("INVALIDATED", "content_changed");
    if (content.site_id !== a.siteId || content.post_id !== a.postId)
      return stop("INVALIDATED", "target_changed");
    const draft = await cms.readPost(
      { id: site.id, baseUrl: site.baseUrl, credentialRef: site.credentialRef },
      a.postId,
    );
    if (draft.status !== "draft" || draft.version !== a.draftVersion)
      return stop("INVALIDATED", "draft_changed");

    await transition(tx, a.orgId, a.id, "execution", "QUEUED", "DISPATCHING", sys, "dispatch", now);
    const [{ n } = { n: 0 }] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(publishAttempts)
      .where(eq(publishAttempts.actionId, a.id));
    const [attempt] = await tx
      .insert(publishAttempts)
      .values({
        orgId: a.orgId,
        actionId: a.id,
        attemptNo: n + 1,
        siteId: a.siteId,
        postId: a.postId,
        snapshotHash: a.snapshotHash,
        startedAt: now,
      })
      .returning();
    if (attempt === undefined) throw new Error("attempt insert returned no row");
    return {
      outcome: "dispatch",
      attemptId: attempt.id,
      attemptNo: attempt.attemptNo,
      snapshot: content,
    };
  });
}

/** Expires every action whose approval offer ended before dispatch. Returns their ids. */
export async function expireApprovals(db: Db, orgId: string, now: Date): Promise<string[]> {
  const due = await db
    .select({ id: actions.id })
    .from(actions)
    .where(
      and(
        eq(actions.orgId, orgId),
        sql`${actions.expiresAt} <= ${now.toISOString()}::timestamptz`,
        sql`${actions.authorizationStatus} IN ('PENDING', 'AUTHORIZED')`,
        sql`${actions.executionStatus} IN ('NOT_STARTED', 'QUEUED')`,
      ),
    );
  const out: string[] = [];
  for (const d of due)
    if (
      await stopBeforeDispatch(
        db,
        orgId,
        d.id,
        "EXPIRED",
        { kind: "system" },
        "expiry",
        now,
        "approval offer expired",
      )
    )
      out.push(d.id);
  return out;
}
