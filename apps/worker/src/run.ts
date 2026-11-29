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
import { and, eq, sql } from "drizzle-orm";
import { type VerifyDeps, runVerify } from "./verify/run.js";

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
  /**
   * Settings of the public-page check (LEV-003c). A worker without them does not claim `verify`
   * jobs, which then wait for one that has them; the entry point always sets them.
   */
  readonly publicCheck?: VerifyDeps["publicCheck"];
  /**
   * Time one job may still need when it starts (two CMS/public requests plus database phases).
   * A job claimed in a batch starts only if this much of its lease is left; otherwise it is
   * left untouched and handed out again when the lease ends (independent review of #121, B1).
   * Default: 2 × the adapter deadline + 5 s.
   */
  readonly jobBudgetMs?: number;
}

/** Default time budget of one job: two adapter deadlines (10 s each) plus 5 s for the database. */
export const DEFAULT_JOB_BUDGET_MS = 25_000;

/**
 * True when the job may start: at least the job budget is left on the lease the batch was
 * claimed with. Checked before any read, so a deferred dispatch has no attempt and is simply
 * handed out again (ADR-001a §3).
 */
/** Refuses a job budget the lease can never hold: every job would be deferred forever. */
export function assertJobBudget(deps: WorkerDeps, leaseSeconds: number): void {
  if ((deps.jobBudgetMs ?? DEFAULT_JOB_BUDGET_MS) > leaseSeconds * 1000)
    throw new Error("the job budget must fit in the lease");
}

export function enoughLeaseLeft(deps: WorkerDeps, claimedAt: Date, leaseSeconds: number) {
  const leaseEnd = claimedAt.getTime() + leaseSeconds * 1000;
  return deps.now().getTime() + (deps.jobBudgetMs ?? DEFAULT_JOB_BUDGET_MS) <= leaseEnd;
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
  return r?.postId == null
    ? null
    : { site: { id: r.id, baseUrl: r.baseUrl, credentialRef: r.credentialRef }, postId: r.postId };
}

export type DispatchRun =
  "published" | "failed" | "unknown" | "stopped" | "skipped" | "claim_lost" | "read_failed";

async function claimIsLive(deps: WorkerDeps, job: ClaimedJob): Promise<boolean> {
  try {
    await withOrg(deps.db, job.orgId, (tx) =>
      tx.execute(
        sql`select assert_job_claim(${job.jobId}::uuid, ${job.claimToken}::uuid, 'dispatch', ${job.actionId}::uuid, ${job.orgId}::uuid, ${deps.now().toISOString()}::timestamptz)`,
      ),
    );
    return true;
  } catch (e) {
    for (let x: unknown = e; x instanceof Error; x = x.cause)
      if (x.message.includes("not a live")) return false;
    throw e;
  }
}

/** D1 read → T1 attempt (committed) → claim re-check → D3 one write → T2 outcome. */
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
  // Last check before the write, in its own short transaction: if the lease was reclaimed
  // since T1 (claim_jobs has turned the action UNKNOWN), this worker must not write
  // (Codex adversarial test, #105). The CMS call below then runs with no transaction open.
  if (!(await claimIsLive(deps, job))) return "claim_lost";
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

/** Job kinds a worker runs: `verify` too once it has the public-check settings (LEV-003d). */
export const WORKER_KINDS = ["dispatch", "reconcile", "verify"] as const;

export const kindsFor = (deps: WorkerDeps) =>
  deps.publicCheck === undefined ? WORKER_KINDS.filter((k) => k !== "verify") : [...WORKER_KINDS];

/** Runs one claimed job of any kind; the verify job is read-only towards the CMS. */
export async function runJob(deps: WorkerDeps, job: ClaimedJob): Promise<string> {
  if (job.kind === "dispatch") return runDispatch(deps, job);
  if (job.kind === "reconcile") return runReconcile(deps, job);
  if (deps.publicCheck === undefined) return "skipped"; // never claimed without the settings
  return runVerify({ ...deps, publicCheck: deps.publicCheck }, job);
}

/** One poll: claim due jobs of the kinds this worker runs, and run each that still has time. */
export async function tick(deps: WorkerDeps, leaseSeconds: number, batch: number) {
  assertJobBudget(deps, leaseSeconds);
  const claimedAt = deps.now();
  const claimed = await claimJobs(deps.db, claimedAt, leaseSeconds, batch, kindsFor(deps));
  const out: { job: ClaimedJob; result: string }[] = [];
  for (const job of claimed)
    out.push({
      job,
      result: enoughLeaseLeft(deps, claimedAt, leaseSeconds) ? await runJob(deps, job) : "deferred",
    });
  return out;
}
