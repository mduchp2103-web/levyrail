import type {
  CmsPost,
  CmsReader,
  CmsSiteRef,
  CmsWriteResult,
  CmsWriter,
} from "@levyrail/contracts";
import {
  type ClaimedJob,
  type Db,
  actions,
  beginDispatchWithRead,
  claimJobs,
  cmsSites,
  recordDispatchOutcome,
  recordReconcile,
  withOrg,
} from "@levyrail/db";
import { and, eq } from "drizzle-orm";

/**
 * One job at a time, one short transaction per database phase (ADR-001c §2, LEV-003 spec §1):
 * no transaction is open while the CMS is called, and `withOrg` never wraps a whole job.
 */
export interface WorkerDeps {
  readonly db: Db;
  readonly reader: CmsReader;
  readonly writer: CmsWriter;
  readonly now: () => Date;
  /** Called after T1 committed and right before the writer (tests observe the attempt here). */
  readonly beforeWrite?: (job: ClaimedJob) => Promise<void>;
}

async function target(
  deps: WorkerDeps,
  job: ClaimedJob,
): Promise<{ site: CmsSiteRef; postId: string } | null> {
  const [r] = await withOrg(deps.db, job.orgId, (tx) =>
    tx
      .select({
        postId: actions.postId,
        id: cmsSites.id,
        baseUrl: cmsSites.baseUrl,
        credentialRef: cmsSites.credentialRef,
      })
      .from(actions)
      .innerJoin(cmsSites, eq(cmsSites.id, actions.siteId))
      .where(and(eq(actions.orgId, job.orgId), eq(actions.id, job.actionId))),
  );
  return r === undefined
    ? null
    : { site: { id: r.id, baseUrl: r.baseUrl, credentialRef: r.credentialRef }, postId: r.postId };
}

export type DispatchRun =
  "published" | "failed" | "unknown" | "stopped" | "skipped" | "claim_lost" | "read_failed";

/** D1 read → T1 attempt (committed) → D3 one write → T2 outcome. */
export async function runDispatch(deps: WorkerDeps, job: ClaimedJob): Promise<DispatchRun> {
  const t = await target(deps, job);
  if (t === null) return "skipped";
  let draft: CmsPost;
  try {
    draft = await deps.reader.readPost(t.site, t.postId);
  } catch {
    // Nothing was sent. The claim lapses and claim_jobs hands the same dispatch out again.
    return "read_failed";
  }
  let decision;
  try {
    decision = await withOrg(deps.db, job.orgId, (tx) =>
      beginDispatchWithRead(tx, job, draft, deps.now()),
    );
  } catch (e) {
    for (let x: unknown = e; x instanceof Error; x = x.cause)
      if (x.message.includes("not a live")) return "claim_lost";
    throw e;
  }
  if (decision.outcome !== "dispatch") return decision.outcome;
  const snap = decision.snapshot as { title: string; content: string };
  if (deps.beforeWrite !== undefined) await deps.beforeWrite(job);
  let result: CmsWriteResult;
  try {
    result = await deps.writer.publishPost(t.site, {
      postId: t.postId,
      title: snap.title,
      content: snap.content,
    });
  } catch {
    // Only the adapter can prove that nothing was written.
    result = { kind: "unknown", reason: "adapter_error" };
  }
  const r = await withOrg(deps.db, job.orgId, (tx) =>
    recordDispatchOutcome(tx, job, decision.attemptNo, result, deps.now()),
  );
  if (r === "claim_lost") return "claim_lost";
  return result.kind === "succeeded" ? "published" : result.kind;
}

/** R1 read (no transaction) → R2 conclusion. Has no writer. */
export async function runReconcile(
  deps: Pick<WorkerDeps, "db" | "reader" | "now">,
  job: ClaimedJob,
) {
  const t = await target(deps as WorkerDeps, job);
  if (t === null) return "skipped" as const;
  let read: CmsPost | null;
  try {
    read = await deps.reader.readPost(t.site, t.postId);
  } catch {
    read = null;
  }
  return withOrg(deps.db, job.orgId, (tx) => recordReconcile(tx, job, read, deps.now()));
}

/** Job kinds this worker runs. Verify jobs stay queued until the verifier lands (LEV-003c). */
export const WORKER_KINDS = ["dispatch", "reconcile"] as const;

/** One poll: claim due jobs of the kinds this worker runs, and run each. */
export async function tick(deps: WorkerDeps, leaseSeconds: number, batch: number) {
  const claimed = await claimJobs(deps.db, deps.now(), leaseSeconds, batch, WORKER_KINDS);
  const out: { job: ClaimedJob; result: string }[] = [];
  for (const job of claimed) {
    if (job.kind === "dispatch") out.push({ job, result: await runDispatch(deps, job) });
    else out.push({ job, result: await runReconcile(deps, job) });
  }
  return out;
}
