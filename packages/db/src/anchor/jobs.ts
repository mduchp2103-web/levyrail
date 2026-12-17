import { DrizzleQueryError, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { sqlStateOf } from "../receipt-signer.js";

/**
 * The worker's side of the anchor queue and the daily build (ADR-023 §3, §6, §6.1; migrations 0123
 * and 0126). Every function here runs as `levyrail_worker` on the worker's own pool, outside any
 * org: the queue and the batches are Levyrail's, not a tenant's, and each database function is a
 * SECURITY DEFINER owner function that checks the claim itself.
 *
 * Outcomes for the caller (rule 5), as in receipt-signer.ts:
 * - `AnchorRefused`: one of the `LRA` classes of §6.1; the database answered and nothing was stored.
 * - `AnchorDbError` with a `code`: the database answered; nothing stored by this statement. 55P03
 *   (`lock_not_available`) means the claim is gone (another worker holds the job, or its lease
 *   ended).
 * - `AnchorDbError` without a `code`: the outcome is unknown (a lost connection). A build is
 *   reconciled by the next run's fresh read (a stored batch is no longer eligible input), never by
 *   calling again with the same tree.
 */

/** The refusal classes of ADR-023 §6.1, one fixed SQLSTATE each (0125, 0126). */
export type AnchorRefusal =
  | "anchor_attempt_live"
  | "anchor_address_busy"
  | "anchor_key_alert"
  | "anchor_key_nonce_ahead"
  | "anchor_nonce_stale"
  | "anchor_batch_too_large"
  | "anchor_batch_mismatch";

const REFUSALS: Readonly<Record<string, AnchorRefusal>> = {
  LRA01: "anchor_attempt_live",
  LRA02: "anchor_address_busy",
  LRA03: "anchor_key_alert",
  LRA04: "anchor_key_nonce_ahead",
  LRA05: "anchor_nonce_stale",
  LRA06: "anchor_batch_too_large",
  LRA07: "anchor_batch_mismatch",
};

/** A refusal of ADR-023 §6.1: the database answered and nothing was stored. */
export class AnchorRefused extends Error {
  override readonly name = "AnchorRefused";
  constructor(readonly refusal: AnchorRefusal) {
    super(refusal);
  }
}

/**
 * Any other failure of an anchor call, with a fixed message: drizzle's own error embeds the
 * query's parameters (the claim token, salts), which must not reach a log. `code` is the SQLSTATE
 * when the database answered; `undefined` when none came back.
 */
export class AnchorDbError extends Error {
  override readonly name = "AnchorDbError";
  constructor(
    fn: string,
    readonly code: string | undefined,
    cause: unknown,
  ) {
    super(`${fn} failed`, { cause });
  }
}

/**
 * The batch's leaves could not be serialised for `record_anchor_batch` (a `RangeError` from
 * `JSON.stringify` or the hex step: a string past the engine's limit). Nothing was sent; the build
 * job handles it as the size cap (C4's nit on #1540: only this step, not any `RangeError`).
 * A stack overflow is also a `RangeError` in V8; the leaves are a flat list, so none can arise here.
 */
export class AnchorBatchTooLargeToSend extends Error {
  override readonly name = "AnchorBatchTooLargeToSend";
  constructor(cause?: unknown) {
    super("anchor batch too large to serialise", { cause });
  }
}

async function call<T>(fn: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const code = sqlStateOf(err);
    if (code !== undefined && Object.hasOwn(REFUSALS, code)) {
      throw new AnchorRefused(REFUSALS[code] as AnchorRefusal);
    }
    const inner = err instanceof DrizzleQueryError ? err.cause : err;
    throw new AnchorDbError(fn, code, inner);
  }
}

const rowsOf = (result: unknown): Record<string, unknown>[] =>
  (result as { rows: Record<string, unknown>[] }).rows;

/** A text or uuid column: a string, never stringified from anything else. */
const text = (fn: string, v: unknown): string => {
  if (typeof v !== "string") throw new Error(`${fn}: unexpected column type`);
  return v;
};
const textOrNull = (fn: string, v: unknown): string | null => (v === null ? null : text(fn, v));

export type AnchorJobKind = "anchor_build" | "anchor_send" | "anchor_check";

/** A claimed anchor job (claim_anchor_jobs, 0123). `batchId` and `chain` are null for a build. */
export interface AnchorJob {
  readonly jobId: string;
  readonly kind: AnchorJobKind;
  readonly batchId: string | null;
  readonly chain: string | null;
  /** How many times the job has been claimed, this claim included. */
  readonly claims: number;
  readonly claimToken: string;
  readonly leaseUntil: Date;
}

/** The job and its claim, as every anchor owner function takes them. */
export interface AnchorClaim {
  readonly jobId: string;
  readonly claimToken: string;
}

/**
 * `claim_anchor_jobs` (0123): due queued jobs of `kinds`, and claimed ones whose lease ended,
 * oldest `run_after` first, each with a new token. A job handed out again starts from a read.
 */
export async function claimAnchorJobs(
  db: Db,
  limit: number,
  leaseSeconds: number,
  kinds: readonly AnchorJobKind[],
): Promise<AnchorJob[]> {
  const r = await call("claim_anchor_jobs", () =>
    db.execute(
      sql`select job_id, kind, batch_id, chain, claims, claim_token, lease_until
            from claim_anchor_jobs(${limit}::integer, ${leaseSeconds}::integer,
                 array(select jsonb_array_elements_text(${JSON.stringify(kinds)}::jsonb)))`,
    ),
  );
  return rowsOf(r).map((x) => ({
    jobId: text("claim_anchor_jobs", x.job_id),
    kind: text("claim_anchor_jobs", x.kind) as AnchorJobKind,
    batchId: textOrNull("claim_anchor_jobs", x.batch_id),
    chain: textOrNull("claim_anchor_jobs", x.chain),
    claims: Number(x.claims),
    claimToken: text("claim_anchor_jobs", x.claim_token),
    leaseUntil: new Date(x.lease_until as string | Date),
  }));
}

/**
 * `queue_anchor_build()` (0123): keeps one build queued or claimed, due at the next 00:15 UTC that
 * has no batch yet. Returns the new job's id, or null when one was already there.
 */
export async function queueAnchorBuild(db: Db): Promise<string | null> {
  const r = await call("queue_anchor_build", () =>
    db.execute(sql`select queue_anchor_build() as id`),
  );
  return textOrNull("queue_anchor_build", rowsOf(r)[0]?.id ?? null);
}

/** `finish_anchor_job` (0123): the claimed job ends as done. */
export async function finishAnchorJob(db: Db, claim: AnchorClaim): Promise<void> {
  await call("finish_anchor_job", () =>
    db.execute(sql`select finish_anchor_job(${claim.jobId}::uuid, ${claim.claimToken}::uuid)`),
  );
}

/**
 * `defer_anchor_job` (0123): the claimed job goes back to queued with a later `run_after` (at most
 * 7 days ahead), or ends as done when an equal job is already queued (it covers this one).
 */
export async function deferAnchorJob(
  db: Db,
  claim: AnchorClaim,
  runAfter: Date,
): Promise<"deferred" | "done"> {
  const at = runAfter.toISOString();
  const r = await call("defer_anchor_job", () =>
    db.execute(
      sql`select defer_anchor_job(${claim.jobId}::uuid, ${claim.claimToken}::uuid,
            ${at}::timestamptz) as o`,
    ),
  );
  const o = rowsOf(r)[0]?.o;
  if (o !== "deferred" && o !== "done") throw new Error("defer_anchor_job: unknown outcome");
  return o;
}

/** One eligible signature for the next batch: its id and its JWS as the API serves it. */
export interface AnchorInputRow {
  readonly signatureId: string;
  readonly jws: string;
}

/** The next batch's input: its cut (the database's) and every eligible signature before it. */
export interface AnchorBatchInput {
  readonly cutAt: Date;
  readonly rows: readonly AnchorInputRow[];
}

/**
 * `anchor_batch_input` (0126): the next cut and its eligible signatures, oldest first, or null
 * when nothing is to be built now. More than the cap raises `AnchorRefused("anchor_batch_too_large")`.
 */
export async function anchorBatchInput(
  db: Db,
  claim: AnchorClaim,
): Promise<AnchorBatchInput | null> {
  const r = await call("anchor_batch_input", () =>
    db.execute(
      sql`select cut_at, signature_id, jws
            from anchor_batch_input(${claim.jobId}::uuid, ${claim.claimToken}::uuid)`,
    ),
  );
  const rows = rowsOf(r);
  const first = rows[0];
  if (first === undefined) return null;
  return {
    cutAt: new Date(first.cut_at as string | Date),
    rows: rows.map((x) => ({
      signatureId: text("anchor_batch_input", x.signature_id),
      jws: text("anchor_batch_input", x.jws),
    })),
  };
}

/** One real leaf of a built tree (ADR-023 §2.2), as `record_anchor_batch` takes it. */
export interface AnchorLeafInput {
  readonly signatureId: string;
  readonly leafIndex: number;
  /** 32 bytes. */
  readonly salt: Uint8Array;
  /** The sibling hashes from the leaf's level up to the root's children, 32 bytes each. */
  readonly path: readonly Uint8Array[];
}

export interface AnchorBatchRecord {
  readonly cutAt: Date;
  readonly treeSize: number;
  /** 32 bytes. */
  readonly root: Uint8Array;
  readonly leaves: readonly AnchorLeafInput[];
  /** The configured chains (CAIP-2), at least one, no repeat; one send job each. */
  readonly chains: readonly string[];
}

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

/**
 * `record_anchor_batch` (0126): stores the batch after rebuilding every leaf and path, with its
 * events and one send job per chain, in one statement. Returns the batch id. A tree that does not
 * check raises `AnchorRefused("anchor_batch_mismatch")`; nothing is stored then.
 */
export async function recordAnchorBatch(
  db: Db,
  claim: AnchorClaim,
  b: AnchorBatchRecord,
): Promise<string> {
  let leaves: string;
  try {
    leaves = JSON.stringify(
      b.leaves.map((l) => ({
        signature_id: l.signatureId,
        leaf_index: l.leafIndex,
        salt: hex(l.salt),
        path: l.path.map(hex).join(""),
      })),
    );
  } catch (err) {
    if (err instanceof RangeError) throw new AnchorBatchTooLargeToSend(err);
    throw err;
  }
  const r = await call("record_anchor_batch", () =>
    db.execute(
      sql`select record_anchor_batch(${claim.jobId}::uuid, ${claim.claimToken}::uuid,
            ${b.cutAt.toISOString()}::timestamptz, ${b.treeSize}::integer, ${Buffer.from(b.root)},
            ${leaves}::jsonb, array(select jsonb_array_elements_text(${JSON.stringify(b.chains)}::jsonb))) as id`,
    ),
  );
  const id = rowsOf(r)[0]?.id;
  if (typeof id !== "string") throw new Error("record_anchor_batch: no batch id returned");
  return id;
}
