import { contentErasedAt } from "./erasure.js";
import {
  type CmsPost,
  type CmsReader,
  type CmsSiteRef,
  CMS_UNPUBLISH_SCHEMA,
  type CmsUnpublishSnapshot,
  cmsContentHash,
  cmsPublishSnapshot,
  cmsUnpublishSnapshot,
  jcsSha256,
} from "@levyrail/contracts";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { actionSnapshots, actions, approvals, cmsSites, publishAttempts } from "../schema.js";
import { type ClaimRef, lockAction, stopBeforeDispatch, transition } from "./transitions.js";

export interface ClaimedJob {
  readonly jobId: string;
  readonly orgId: string;
  readonly kind:
    | "dispatch"
    | "reconcile"
    | "verify"
    | "token_expiry"
    | "expire"
    | "vat.info"
    | "receipt_sign"
    | "receipt_resign";
  readonly actionId: string;
  readonly claims: number;
  /** Present to every later call for this job (fencing, ADR-001a §2). */
  readonly claimToken: string;
}

/**
 * Claims due jobs (SKIP LOCKED, lease, fresh claim token). An expired dispatch lease comes back as
 * the same dispatch when nothing was sent yet, or as a read-only `reconcile` job with execution
 * UNKNOWN when an attempt exists (ADR-001a §3). Runs without org context.
 */
export async function claimJobs(
  db: Db,
  now: Date,
  leaseSeconds: number,
  limit = 10,
  kinds?: readonly ClaimedJob["kind"][],
): Promise<ClaimedJob[]> {
  // `kinds`: only these job kinds are claimed (migration 0014); default every kind.
  const r: unknown = await db.execute(
    kinds === undefined
      ? sql`select job_id, org_id, kind, action_id, claims, claim_token from claim_jobs(${limit}, ${now.toISOString()}::timestamptz, ${leaseSeconds})`
      : sql`select job_id, org_id, kind, action_id, claims, claim_token from claim_jobs(${limit}, ${now.toISOString()}::timestamptz, ${leaseSeconds}, ${`{${kinds.join(",")}}`}::text[])`,
  );
  return (
    r as {
      rows: {
        job_id: string;
        org_id: string;
        kind: ClaimedJob["kind"];
        action_id: string;
        claims: number;
        claim_token: string;
      }[];
    }
  ).rows.map((x) => ({
    jobId: x.job_id,
    orgId: x.org_id,
    kind: x.kind,
    actionId: x.action_id,
    claims: x.claims,
    claimToken: x.claim_token,
  }));
}

/** The job kinds that read the customer's own site (0195): their time is counted per org. */
export const SITE_READ_KINDS: ReadonlySet<string> = new Set(["dispatch", "reconcile", "verify"]);

/**
 * F16-48 + L1-1 (0195): the worker's note after a site-reading job it holds. `slow`: the org's
 * site reads in this lease took too long; the org's site jobs are then handed out after every
 * other due job until the returned time (lease x 2^strikes, at most 1 hour). Not slow: the
 * strikes go back to 0 and the org is not slow any more; returns null. The org is the job's own.
 * Only the worker role may call it.
 */
export async function noteSiteRead(
  db: Db,
  claim: { readonly jobId: string; readonly claimToken: string },
  slow: boolean,
  now: Date,
  leaseSeconds: number,
): Promise<Date | null> {
  const r: unknown = await db.execute(
    sql`select note_site_read(${claim.jobId}::uuid, ${claim.claimToken}::uuid, ${slow}, ${now.toISOString()}::timestamptz, ${leaseSeconds}) as until`,
  );
  const until = (r as { rows: { until: Date | string | null }[] }).rows[0]?.until ?? null;
  return until === null ? null : new Date(until);
}

/** Ends a claimed job; only the current claim token works (ADR-001a §2). */
export async function finishJob(
  db: Db,
  claim: ClaimRef,
  status: "done" | "cancelled",
): Promise<boolean> {
  const r: unknown = await db.execute(
    sql`select finish_job(${claim.jobId}::uuid, ${status}, ${claim.claimToken}::uuid) as ok`,
  );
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
 * the job is still this worker's live dispatch claim (token, lease; otherwise it refuses and
 * writes nothing), authorization, expiry, approval on the same snapshot hash, and a fresh read of
 * the draft (still a draft, same version AND same content digest, ADR-001a §4). Any difference
 * → INVALIDATED (or EXPIRED) and no attempt.
 * Otherwise execution → DISPATCHING and the attempt row are written BEFORE the caller talks to
 * the CMS. Run inside `withOrg(db, job.orgId, …)`.
 */
export async function beginDispatch(
  db: Db,
  cms: CmsReader,
  job: Pick<ClaimedJob, "jobId" | "orgId" | "actionId" | "claimToken">,
  now: Date,
): Promise<DispatchDecision> {
  return beginDispatchWith(db, job, (site, postId) => cms.readPost(site, postId), now);
}

/**
 * `beginDispatch` with a draft read taken BEFORE the transaction (ADR-001c §2, LEV-003 spec
 * §1.1 D1–D2): the worker reads the draft with no transaction open and passes the result here;
 * the claim, approval and snapshot checks stay inside the transaction.
 */
export async function beginDispatchWithRead(
  db: Db,
  job: Pick<ClaimedJob, "jobId" | "orgId" | "actionId" | "claimToken">,
  draftRead: CmsPost,
  now: Date,
): Promise<DispatchDecision> {
  return beginDispatchWith(db, job, () => Promise.resolve(draftRead), now);
}

async function beginDispatchWith(
  db: Db,
  job: Pick<ClaimedJob, "jobId" | "orgId" | "actionId" | "claimToken">,
  readDraft: (site: CmsSiteRef, postId: string) => Promise<CmsPost>,
  now: Date,
): Promise<DispatchDecision> {
  const sys = { kind: "system" } as const;
  return db.transaction(async (tx) => {
    // Fencing first: raises (and writes nothing) unless this is the live dispatch claim of
    // exactly this action in exactly this org (Codex, #59).
    await tx.execute(
      sql`select assert_job_claim(${job.jobId}::uuid, ${job.claimToken}::uuid, 'dispatch', ${job.actionId}::uuid, ${job.orgId}::uuid, ${now.toISOString()}::timestamptz)`,
    );
    await lockAction(tx, job.actionId);
    const [a] = await tx
      .select()
      .from(actions)
      .where(and(eq(actions.orgId, job.orgId), eq(actions.id, job.actionId)));
    if (a === undefined) return { outcome: "skipped", reason: "action not found in this org" };
    if (a.authorizationStatus !== "AUTHORIZED" || a.executionStatus !== "QUEUED") {
      // A repeated delivery of the live claim after the attempt (DISPATCHING) keeps the job
      // claimed: its lease expiry is what leads claim_jobs to reconciliation (Codex, #59 at
      // 78eead2). The database refuses to end the only dispatch of a QUEUED or DISPATCHING
      // action anyway (jobs_dispatch_end).
      if (a.executionStatus !== "DISPATCHING" && a.executionStatus !== "QUEUED")
        await finishJob(tx, job, "cancelled");
      return {
        outcome: "skipped",
        reason: `action is ${a.authorizationStatus}/${a.executionStatus}`,
      };
    }
    const stop = async (to: "EXPIRED" | "INVALIDATED", reason: string) => {
      await stopBeforeDispatch(tx, a.orgId, a.id, to, sys, "dispatch_check", now, reason, job);
      return { outcome: "stopped", reason } as const;
    };
    if (a.expiresAt.getTime() <= now.getTime())
      return stop("EXPIRED", "approval offer expired before dispatch");
    const [ap] = await tx.select().from(approvals).where(eq(approvals.actionId, a.id));
    const [snap] = await tx
      .select()
      .from(actionSnapshots)
      .where(eq(actionSnapshots.actionId, a.id));
    // A generic action has no site (ADR-006 §2.7) and cannot be queued (0024); without a site
    // row the existing stop below applies.
    const [site] =
      a.siteId === null ? [] : await tx.select().from(cmsSites).where(eq(cmsSites.id, a.siteId));
    // Authorized by its recorded policy decision (ADR-008 §2.4): ALLOW needs no approval and
    // has none (0031 refuses one); REQUIRE_APPROVAL needs an approve decision; anything else
    // was never authorized to run, whatever queued it.
    const authorized =
      a.policyDecision === "ALLOW"
        ? ap === undefined
        : a.policyDecision === "REQUIRE_APPROVAL" && ap?.decision === "approve";
    if (!authorized || snap === undefined || site === undefined)
      return stop("INVALIDATED", "approval or snapshot missing");
    // Erased content never runs (ADR-010 §2.4 point 1): stop here, before the draft is read.
    if ((await contentErasedAt(tx, a.orgId)) !== null) return stop("INVALIDATED", "content_erased");
    let content: Record<string, unknown>;
    if (a.type === "cms.unpublish_post") {
      const undo = await checkUndo(tx, a, ap, snap.content, site, readDraft);
      if (undo.stop !== null) return stop("INVALIDATED", undo.stop);
      content = undo.content;
    } else {
      const publish = snap.content as {
        title: string;
        content: string;
        agent_id: string;
        post_id: string;
        site_id: string;
        draft_version: string;
        expires_at: string;
      };
      // Recompute the hash from the stored snapshot: it must be what was approved, or what the
      // policy allowed (the action's own hash).
      const { hash } = cmsPublishSnapshot({
        org_id: a.orgId,
        agent_id: publish.agent_id,
        site_id: publish.site_id,
        post_id: publish.post_id,
        draft_version: publish.draft_version,
        title: publish.title,
        content: publish.content,
        expires_at: publish.expires_at,
      });
      if ((ap !== undefined && hash !== ap.snapshotHash) || hash !== a.snapshotHash)
        return stop("INVALIDATED", "content_changed");
      if (publish.site_id !== a.siteId || publish.post_id !== a.postId)
        return stop("INVALIDATED", "target_changed");
      const draft = await readDraft(
        { id: site.id, baseUrl: site.baseUrl, credentialRef: site.credentialRef },
        a.postId,
      );
      if (
        draft.status !== "draft" ||
        draft.version !== a.draftVersion ||
        cmsContentHash(draft.title, draft.content) !== a.sourceDraftDigest
      )
        return stop("INVALIDATED", "draft_changed");
      content = publish;
    }
    // Both branches compared them with the snapshot's; restated for the type of the insert.
    if (a.siteId === null || a.postId === null) return stop("INVALIDATED", "target_changed");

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

/** The stored snapshot read as an undo's, or null when its shape is not one (no guess). */
function undoSnapshot(v: unknown): CmsUnpublishSnapshot | null {
  const u = v as Partial<Record<keyof CmsUnpublishSnapshot, unknown>> | null;
  if (typeof u !== "object" || u === null || u.schema !== CMS_UNPUBLISH_SCHEMA) return null;
  const s = (x: unknown) => typeof x === "string";
  const t = u.target_state as Partial<Record<string, unknown>> | null | undefined;
  if (
    ![
      u.agent_id,
      u.site_id,
      u.post_id,
      u.undoes_action_id,
      u.original_snapshot_hash,
      u.expires_at,
    ].every(s) ||
    !(u.summary === null || s(u.summary)) ||
    typeof t !== "object" ||
    t === null ||
    ![t.status, t.modified_gmt, t.content_hash].every(s)
  )
    return null;
  return u as CmsUnpublishSnapshot;
}

/**
 * The checks of an undo before its write (ADR-020 §2.4, §3.2, §6 item 2a): the row is an undo; its
 * stored snapshot is exactly the one built for it (rebuilt from its fields, and its own bytes) and
 * the one approved; it names this action's original (with the original's snapshot hash), site,
 * post and version; and a fresh read of the post finds it as the original's evidence left it:
 * published, at `expected_version`, with the same text. Anything else stops it (rule 4) with no
 * attempt and no write.
 */
async function checkUndo(
  tx: Db,
  a: typeof actions.$inferSelect,
  ap: { snapshotHash: string } | undefined,
  stored: unknown,
  site: { id: string; baseUrl: string; credentialRef: string },
  readPost: (site: CmsSiteRef, postId: string) => Promise<CmsPost>,
): Promise<{ stop: string; content?: never } | { stop: null; content: Record<string, unknown> }> {
  if (a.undoesActionId === null) return { stop: "target_changed" };
  const u = undoSnapshot(stored);
  if (u === null) return { stop: "content_changed" };
  const { snapshot, hash } = cmsUnpublishSnapshot({
    org_id: a.orgId,
    agent_id: u.agent_id,
    site_id: u.site_id,
    post_id: u.post_id,
    undoes_action_id: u.undoes_action_id,
    original_snapshot_hash: u.original_snapshot_hash,
    target_state: u.target_state,
    summary: u.summary,
    expires_at: u.expires_at,
  });
  if (
    ap === undefined ||
    jcsSha256(stored) !== hash ||
    hash !== ap.snapshotHash ||
    hash !== a.snapshotHash
  )
    return { stop: "content_changed" };
  const [original] = await tx
    .select({ snapshotHash: actions.snapshotHash })
    .from(actions)
    .where(and(eq(actions.orgId, a.orgId), eq(actions.id, a.undoesActionId)));
  if (
    original?.snapshotHash !== u.original_snapshot_hash ||
    u.site_id !== a.siteId ||
    u.post_id !== a.postId ||
    u.undoes_action_id !== a.undoesActionId ||
    snapshot.expected_version !== a.draftVersion
  )
    return { stop: "target_changed" };
  const post = await readPost(
    { id: site.id, baseUrl: site.baseUrl, credentialRef: site.credentialRef },
    a.postId,
  );
  if (
    post.status !== "publish" ||
    post.version !== snapshot.expected_version ||
    cmsContentHash(post.title, post.content) !== snapshot.target_state.content_hash
  )
    return { stop: "target_changed_since_evidence" };
  return { stop: null, content: snapshot as unknown as Record<string, unknown> };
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
