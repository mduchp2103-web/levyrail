import type {
  CmsPost,
  CmsReader,
  CmsSiteRef,
  CmsWriteResult,
  CmsWriter,
} from "@levyrail/contracts";
import {
  type Adapter,
  type AdapterContext,
  type AdapterRegistry,
  type AnySnapshot,
  cmsPublishAdapter,
  cmsUnpublishAdapter,
  createRegistry,
  customAdapter,
  httpRequestAdapter,
} from "@levyrail/actions-core";
import {
  discordPostMessageAdapter,
  gmailSendMessageAdapter,
  mailchimpCreateCampaignAdapter,
  notionArchivePageAdapter,
  notionCreatePageAdapter,
  notionUpdatePageAdapter,
  searchConsoleSubmitSitemapAdapter,
  shopifyPublishArticleAdapter,
  shopifyPublishProductAdapter,
  webflowPublishItemAdapter,
  shopifyRefundAdapter,
  slackDeleteMessageAdapter,
  slackPostMessageAdapter,
  stripeRefundAdapter,
  teamsPostMessageAdapter,
  woocommerceCreateProductAdapter,
  woocommerceRefundOrderAdapter,
} from "@levyrail/connectors-verified";
import {
  type ClaimedJob,
  type Db,
  actionSnapshots,
  actions,
  beginDispatch,
  beginDispatchWithRead,
  claimJobs,
  claimVerificationSignJobs,
  cmsSites,
  recordDispatchOutcome,
  recordReconcile,
  runActionExpiry,
  runTokenExpiry,
  withOrg,
} from "@levyrail/db";
import { and, eq, sql } from "drizzle-orm";
import { type CmsFor, cmsOfJob } from "./credentials.js";
import { runObserve } from "./observe.js";
import { type SigningDeps, runReceiptSign } from "./receipt-sign-job.js";
import { runVerificationSign } from "./verification-sign-job.js";
import { type VatDeps, runVatInfo } from "./vat.js";
import { type VerifyDeps, runVerify } from "./verify/run.js";

/**
 * One job at a time, one short transaction per database phase (ADR-001c §2, LEV-003 spec §1):
 * no transaction is open while the CMS is called, and `withOrg` never wraps a whole job.
 */
export interface WorkerDeps {
  readonly db: Db;
  readonly reader: CmsReader;
  readonly writer: CmsWriter;
  /**
   * The CMS client of one job, its credential resolved once from the site's sealed row (#1234,
   * ADR-006 §2.2). The entry point sets it; without it (tests) `reader`/`writer` are used.
   */
  readonly cmsFor?: CmsFor;
  readonly now: () => Date;
  /**
   * The adapters this worker may run (ADR-006 §2.4): the worker resolves the adapter of the
   * stored action's type instead of calling the WordPress package. Default: the built-in ones.
   */
  readonly registry?: AdapterRegistry;
  /** Called after T1 committed and right before the writer (tests observe the attempt here). */
  readonly beforeWrite?: (job: ClaimedJob) => Promise<void>;
  /**
   * Settings of the public-page check (LEV-003c). A worker without them does not claim `verify`
   * jobs, which then wait for one that has them; the entry point always sets them.
   */
  readonly publicCheck?: VerifyDeps["publicCheck"];
  /** The key of the connector secrets (F1 spec §5a); the entry point reads it from the environment. */
  readonly connector?: VerifyDeps["connector"] | undefined;
  /**
   * Time one job may still need when it starts (two CMS/public requests plus database phases).
   * A job claimed in a batch starts only if this much of its lease is left; otherwise it is
   * left untouched and handed out again when the lease ends (independent review of #121, B1).
   * Default: 2 × the adapter deadline + 5 s.
   */
  readonly jobBudgetMs?: number;
  /**
   * VIES and the rates table of the `vat.info` job (ADR-012 §2.4). A worker without them does not
   * claim that job, which then waits for one that has them; the entry point always sets them.
   */
  readonly vat?: VatDeps;
  /**
   * Receipt signing (ADR-018a §2.2, §2.5). Without it, or while its gate is off, signing jobs are
   * not claimed and wait; the entry point always sets it (off when no key is configured).
   */
  readonly signing?: SigningDeps;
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

/**
 * The built-in adapters (docs/lev-013/spec.md §6.2). Built when this module loads: a wrong set
 * throws there, before the worker claims anything (the intended stop at start-up; the messages
 * are fixed strings).
 */
export const DEFAULT_REGISTRY: AdapterRegistry = createRegistry([
  cmsPublishAdapter,
  cmsUnpublishAdapter,
  httpRequestAdapter,
  stripeRefundAdapter,
  shopifyRefundAdapter,
  notionUpdatePageAdapter,
  webflowPublishItemAdapter,
  searchConsoleSubmitSitemapAdapter,
  notionCreatePageAdapter,
  shopifyPublishProductAdapter,
  shopifyPublishArticleAdapter,
  slackPostMessageAdapter,
  discordPostMessageAdapter,
  teamsPostMessageAdapter,
  gmailSendMessageAdapter,
  mailchimpCreateCampaignAdapter,
  woocommerceRefundOrderAdapter,
  woocommerceCreateProductAdapter,
  // Reverse types (ADR-020 §3.1): proposed only through the undo route, verified here as any other.
  notionArchivePageAdapter,
  slackDeleteMessageAdapter,
  customAdapter,
]);

interface Target {
  readonly site: CmsSiteRef;
  readonly postId: string;
  /** The stored action's type and approved snapshot: what the adapter is resolved and called with. */
  readonly type: string;
  /** Null when the action has no snapshot row: the database checks then decide, as before. */
  readonly snapshot: AnySnapshot | null;
  /** The org's content was erased (ADR-010 §2.4 point 1): nothing is read from or sent outside. */
  readonly erased: boolean;
}

async function target(deps: Pick<WorkerDeps, "db">, job: ClaimedJob): Promise<Target | null> {
  const [r] = await withOrg(deps.db, job.orgId, (tx) =>
    tx
      .select({
        postId: actions.postId,
        type: actions.type,
        id: cmsSites.id,
        baseUrl: cmsSites.baseUrl,
        credentialRef: cmsSites.credentialRef,
        snapshot: actionSnapshots.content,
        erased: sql<boolean>`exists (select 1 from org_content_erasures e where e.org_id = ${actions.orgId})`,
      })
      .from(actions)
      .innerJoin(cmsSites, eq(cmsSites.id, actions.siteId))
      // A left join: an action without a snapshot must still reach the database checks, which
      // stop it (dispatch: INVALIDATED; reconcile: not UNKNOWN) and end the job.
      .leftJoin(actionSnapshots, eq(actionSnapshots.actionId, actions.id))
      .where(and(eq(actions.orgId, job.orgId), eq(actions.id, job.actionId))),
  );
  return r?.postId == null
    ? null
    : {
        site: { id: r.id, baseUrl: r.baseUrl, credentialRef: r.credentialRef },
        postId: r.postId,
        type: r.type,
        snapshot: (r.snapshot as AnySnapshot | null) ?? null,
        erased: r.erased,
      };
}

/**
 * The adapter that executes this stored action in managed mode, or null: no adapter for the
 * type, the type is not managed, or the adapter cannot execute. Decided before anything is
 * recorded or sent. Always `managed`: only managed actions are ever queued for dispatch (the
 * database refuses to queue a generic action, and a cms_post action is managed by constraint).
 */
function managedAdapter(deps: Pick<WorkerDeps, "registry">, type: string): Adapter | null {
  const found = (deps.registry ?? DEFAULT_REGISTRY).resolve(type, "managed");
  return "refused" in found || typeof found.execute !== "function" ? null : found;
}

/** What an adapter call receives: only stored values and the worker's own ports (rules 2, 16). */
const context = (
  deps: Pick<WorkerDeps, "reader"> & { readonly writer?: CmsWriter },
  job: ClaimedJob,
  t: Target,
  snapshot: AnySnapshot,
): AdapterContext => ({
  org_id: job.orgId,
  action_id: job.actionId,
  snapshot,
  credential_ref: t.site.credentialRef,
  ports: {
    cms_site: t.site,
    cms_reader: deps.reader,
    ...(deps.writer === undefined ? {} : { cms_writer: deps.writer }),
  },
});

const isPost = (v: unknown): v is CmsPost => {
  const p = v as Partial<CmsPost> | null | undefined;
  return (
    typeof p === "object" &&
    p !== null &&
    typeof p.postId === "string" &&
    typeof p.status === "string" &&
    typeof p.version === "string" &&
    typeof p.title === "string" &&
    typeof p.content === "string" &&
    typeof p.link === "string"
  );
};

/**
 * The CMS's own result for `publish_attempts` (ADR-006 §2.4): the adapter's `detail` when it is
 * a complete result with the adapter's own verdict; otherwise the same verdict built from the
 * generic result, so the attempt never records more than the adapter said. A success that
 * cannot be recorded in full (no post) is `unknown`: the read-back concludes it, never a guess.
 */
function writeResult(r: Awaited<ReturnType<NonNullable<Adapter["execute"]>>>): CmsWriteResult {
  const d = r.detail as Partial<CmsWriteResult> | null | undefined;
  if (typeof d === "object" && d !== null && d.kind === r.kind) {
    if (d.kind === "succeeded" && isPost(d.post)) return { kind: "succeeded", post: d.post };
    if (
      d.kind === "failed" &&
      typeof d.errorClass === "string" &&
      (d.httpStatus === null || typeof d.httpStatus === "number")
    )
      return { kind: "failed", errorClass: d.errorClass, httpStatus: d.httpStatus };
    if (d.kind === "unknown" && typeof d.reason === "string")
      return { kind: "unknown", reason: d.reason };
  }
  if (r.kind === "failed") return { kind: "failed", errorClass: r.code, httpStatus: null };
  return { kind: "unknown", reason: r.kind === "unknown" ? r.code : "adapter_no_detail" };
}

export type DispatchRun =
  | "published"
  | "failed"
  | "unknown"
  | "stopped"
  | "skipped"
  | "claim_lost"
  | "read_failed"
  | "paused";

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

const NO_READ: CmsReader = {
  readPost: () => Promise.reject(new Error("erased content: the draft is not read")),
};

/** D1 read → T1 attempt (committed) → claim re-check → D3 one write → T2 outcome. */
export async function runDispatch(deps: WorkerDeps, job: ClaimedJob): Promise<DispatchRun> {
  const t = await target(deps, job);
  if (t === null) return "skipped";
  // No adapter that can execute this type: nothing is read, recorded or sent.
  const adapter = managedAdapter(deps, t.type);
  if (adapter?.execute === undefined) return "skipped";
  if (t.erased) {
    // The dispatch check stops at the marker before it would read the draft: the reader given
    // here is never called.
    const stopped = await withOrg(deps.db, job.orgId, (tx) =>
      beginDispatch(tx, NO_READ, job, deps.now()),
    );
    return stopped.outcome === "dispatch" ? "skipped" : stopped.outcome;
  }
  // One credential for the read and the write; nothing is read from the database between them.
  const cms = { ...deps, ...(await cmsOfJob(deps, job.orgId, t.site)) };
  let draft: CmsPost;
  try {
    draft = await cms.reader.readPost(t.site, t.postId);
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
    for (let x: unknown = e; x instanceof Error; x = x.cause) {
      if (x.message.includes("not a live")) return "claim_lost";
      // A kill switch came on after the claim (SQLSTATE LRW01, spec §5.1): the attempt insert was
      // refused, so there is no attempt and no write. Nothing is recorded; the claim lapses and
      // claim_jobs hands the job out again once the switch is off.
      if ((x as { code?: unknown }).code === "LRW01") return "paused";
    }
    throw e;
  }
  if (decision.outcome !== "dispatch") return decision.outcome;
  if (deps.beforeWrite !== undefined) await deps.beforeWrite(job);
  // Last check before the write, in its own short transaction: if the lease was reclaimed
  // since T1 (claim_jobs has turned the action UNKNOWN), this worker must not write
  // (Codex adversarial test, #105). The CMS call below then runs with no transaction open.
  if (!(await claimIsLive(deps, job))) return "claim_lost";
  // The one write, through the adapter, with the snapshot the dispatch decision just verified
  // against the approval (not the copy read before T1).
  let result: CmsWriteResult;
  try {
    result = writeResult(
      await adapter.execute(context(cms, job, t, decision.snapshot as unknown as AnySnapshot)),
    );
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
  deps: Pick<
    WorkerDeps,
    "db" | "reader" | "cmsFor" | "now" | "registry" | "publicCheck" | "connector"
  >,
  job: ClaimedJob,
) {
  const t = await target(deps, job);
  if (t === null) {
    // Not a cms_post action: a generic one is observed through its adapter (ADR-007 §2.4).
    const [kind] = await withOrg(deps.db, job.orgId, (tx) =>
      tx
        .select({ targetKind: actions.targetKind })
        .from(actions)
        .where(and(eq(actions.orgId, job.orgId), eq(actions.id, job.actionId))),
    );
    if (kind?.targetKind !== "generic") return "skipped" as const;
    return runObserve(
      {
        db: deps.db,
        now: deps.now,
        registry: deps.registry ?? DEFAULT_REGISTRY,
        ...(deps.publicCheck === undefined ? {} : { publicCheck: deps.publicCheck }),
        ...(deps.connector === undefined ? {} : { connector: deps.connector }),
      },
      job,
    );
  }
  const adapter = managedAdapter(deps, t.type);
  if (adapter?.observe_result === undefined) return "skipped" as const;
  // The adapter's read-back; `detail` is the post as the CMS returned it. No writer is passed.
  // Without a snapshot nothing is read: recordReconcile ends the job as before.
  let read: CmsPost | null = null;
  if (t.snapshot !== null && !t.erased) {
    // Outside the try: a database error is thrown (the claim lapses), not read as "nothing seen".
    const { reader } = await cmsOfJob(deps, job.orgId, t.site);
    try {
      const seen = await adapter.observe_result(context({ reader }, job, t, t.snapshot));
      read = seen.kind !== "inconclusive" && isPost(seen.detail) ? seen.detail : null;
    } catch {
      read = null;
    }
  }
  return withOrg(deps.db, job.orgId, (tx) => recordReconcile(tx, job, read, deps.now()));
}

/**
 * Job kinds a worker runs: `verify` too once it has the public-check settings (LEV-003d).
 * `token_expiry` and `expire` (ADR-007 §2.4) are database work only: no network, no adapter.
 * `vat.info` (ADR-012 §2.4) once it has VIES and the rates table.
 */
export const WORKER_KINDS = [
  "dispatch",
  "reconcile",
  "verify",
  "token_expiry",
  "expire",
  "vat.info",
  "receipt_sign",
  "receipt_resign",
] as const;

export const kindsFor = (deps: WorkerDeps) =>
  WORKER_KINDS.filter(
    (k) =>
      (k !== "verify" || deps.publicCheck !== undefined) &&
      (k !== "vat.info" || deps.vat !== undefined) &&
      // ADR-018a §2.2: while signing is off, signing jobs are not claimed (no growing claims).
      ((k !== "receipt_sign" && k !== "receipt_resign") || deps.signing?.gate.on === true),
  );

/** Runs one claimed job of any kind; the verify job is read-only towards the CMS. */
export async function runJob(deps: WorkerDeps, job: ClaimedJob): Promise<string> {
  if (job.kind === "receipt_sign" || job.kind === "receipt_resign")
    // Never claimed without a signer whose key checked out (kindsFor); off meanwhile → deferred.
    return deps.signing === undefined
      ? "skipped"
      : runReceiptSign(deps.db, deps.signing, job, deps.now);
  if (job.kind === "dispatch") return runDispatch(deps, job);
  if (job.kind === "reconcile") return runReconcile(deps, job);
  if (job.kind === "token_expiry")
    return withOrg(deps.db, job.orgId, (tx) => runTokenExpiry(tx, job, deps.now()));
  if (job.kind === "expire")
    return withOrg(deps.db, job.orgId, (tx) => runActionExpiry(tx, job, deps.now()));
  if (job.kind === "vat.info")
    return deps.vat === undefined ? "skipped" : runVatInfo({ ...deps, vat: deps.vat }, job);
  if (deps.publicCheck === undefined) return "skipped"; // never claimed without the settings
  return runVerify(
    { ...deps, publicCheck: deps.publicCheck, registry: deps.registry ?? DEFAULT_REGISTRY },
    job,
  );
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

/** The longest lease `claim_verification_sign_job` grants (0159). */
const VERIFICATION_SIGN_MAX_LEASE_S = 600;

/**
 * One pass of verification signing (ADR-032 §3.6), in the loop's cadence, right after its batch:
 * claims due `verification_sign_jobs` only while the signing gate is on (as `kindsFor` does for
 * `receipt_sign`), and signs each. A job that throws is reported and left to its lease; the rest
 * still run. Returns how many jobs were claimed.
 */
export async function runVerificationSignPass(
  deps: WorkerDeps,
  leaseSeconds: number,
  batch: number,
  onError: (e: unknown) => void,
  stopped: () => boolean = () => false,
): Promise<number> {
  const signing = deps.signing;
  if (signing?.gate.on !== true) return 0;
  const claimed = await claimVerificationSignJobs(
    deps.db,
    Math.min(Math.max(1, batch), 100),
    Math.min(Math.max(1, leaseSeconds), VERIFICATION_SIGN_MAX_LEASE_S),
  );
  for (const job of claimed) {
    if (stopped()) break;
    try {
      await runVerificationSign(deps.db, signing, job, deps.now);
    } catch (e) {
      onError(e);
    }
  }
  return claimed.length;
}
