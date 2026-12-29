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

/** The refusal classes of ADR-023 §6.1 and ADR-035 §4, one fixed SQLSTATE each (0125, 0126, 0164, 0165). */
export type AnchorRefusal =
  | "anchor_attempt_live"
  | "anchor_address_busy"
  | "anchor_key_alert"
  | "anchor_key_nonce_ahead"
  | "anchor_nonce_stale"
  | "anchor_batch_too_large"
  | "anchor_batch_mismatch"
  | "anchor_timestamp_stamped"
  | "anchor_timestamp_open"
  | "anchor_timestamp_series_done"
  | "anchor_timestamp_not_yours"
  | "anchor_timestamp_enqueue_refused"
  | "anchor_timestamp_time_out_of_range";

const REFUSALS: Readonly<Record<string, AnchorRefusal>> = {
  LRA01: "anchor_attempt_live",
  LRA02: "anchor_address_busy",
  LRA03: "anchor_key_alert",
  LRA04: "anchor_key_nonce_ahead",
  LRA05: "anchor_nonce_stale",
  LRA06: "anchor_batch_too_large",
  LRA07: "anchor_batch_mismatch",
  LRA08: "anchor_timestamp_stamped",
  LRA09: "anchor_timestamp_open",
  LRA10: "anchor_timestamp_series_done",
  LRA11: "anchor_timestamp_not_yours",
  LRA12: "anchor_timestamp_enqueue_refused",
  LRA14: "anchor_timestamp_time_out_of_range",
};

/** A refusal of ADR-023 §6.1: the database answered and nothing was stored. */
export class AnchorRefused extends Error {
  override readonly name = "AnchorRefused";
  constructor(
    readonly refusal: AnchorRefusal,
    /** With `anchor_timestamp_open`: the open attempt's number, to settle before asking again. */
    readonly attempt?: number,
    /** With `anchor_timestamp_enqueue_refused`: why, LRA12's closed DETAIL code (0165). */
    readonly detail?: AnchorEnqueueRefusal,
  ) {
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

/** LRA12's DETAIL (0165): the batch is not the claimed build job's, or it was asked for already. */
export type AnchorEnqueueRefusal = "not_this_build" | "already_asked";

/** LRA12's closed DETAIL code, if the error carries one. */
function enqueueRefusalOf(err: unknown): AnchorEnqueueRefusal | undefined {
  let e: unknown = err;
  for (let i = 0; i < 8 && e !== null && typeof e === "object"; i++) {
    const d = (e as { detail?: unknown }).detail;
    if (d === "not_this_build" || d === "already_asked") return d;
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}

/** The `attempt=N` of a refusal's DETAIL (LRA09), if any. */
function attemptOf(err: unknown): number | undefined {
  let e: unknown = err;
  for (let i = 0; i < 8 && e !== null && typeof e === "object"; i++) {
    const d = (e as { detail?: unknown }).detail;
    const m = typeof d === "string" ? /^attempt=([1-9][0-9]{0,8})$/.exec(d) : null;
    if (m !== null) return Number(m[1]);
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}

async function call<T>(fn: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const code = sqlStateOf(err);
    if (code !== undefined && Object.hasOwn(REFUSALS, code)) {
      throw new AnchorRefused(
        REFUSALS[code] as AnchorRefusal,
        attemptOf(err),
        code === "LRA12" ? enqueueRefusalOf(err) : undefined,
      );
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

export type AnchorJobKind = "anchor_build" | "anchor_send" | "anchor_check" | "anchor_timestamp";

/**
 * A claimed anchor job (claim_anchor_jobs, 0123; anchor_timestamp since 0164). `batchId` and
 * `chain` are null for a build; `chain` is null for a timestamp job.
 */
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

/**
 * The kind of a leaf (0180; ADR-023 §2.1 amended): the signature of a receipt, a verification or a
 * confirmation. Each kind's JWS carries its own header (`levyrail-receipt+jws`,
 * `levyrail-verification+jws`, `levyrail-confirmation+jws`), so the leaves of two kinds never hash the
 * same bytes. Code that knows a kind is deployed before the migration that hands it out.
 */
export type AnchorLeafKind = "receipt" | "verification" | "confirmation";

const LEAF_KINDS: readonly string[] = ["receipt", "verification", "confirmation"];

/**
 * One eligible signature for the next batch: its id, its JWS as the database rebuilds it for its
 * kind, and that kind. A row with no kind is a receipt, as `record_anchor_batch` reads a leaf with
 * no kind; `anchorBatchInput` always gives one.
 */
export interface AnchorInputRow {
  readonly signatureId: string;
  readonly jws: string;
  readonly kind?: AnchorLeafKind;
}

/** The next batch's input: its cut (the database's) and every eligible signature before it. */
export interface AnchorBatchInput {
  readonly cutAt: Date;
  readonly rows: readonly (AnchorInputRow & { readonly kind: AnchorLeafKind })[];
}

/**
 * `anchor_batch_input` (0126, 0180): the next cut and its eligible signatures of every kind, in
 * the database's order (signed_at, id), or null when nothing is to be built now. More than the cap
 * raises `AnchorRefused("anchor_batch_too_large")`. A kind this code does not know is an error.
 */
export async function anchorBatchInput(
  db: Db,
  claim: AnchorClaim,
): Promise<AnchorBatchInput | null> {
  const r = await call("anchor_batch_input", () =>
    db.execute(
      sql`select cut_at, signature_id, jws, kind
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
      kind: leafKind(text("anchor_batch_input", x.kind)),
    })),
  };
}

const leafKind = (k: string): AnchorLeafKind => {
  if (!LEAF_KINDS.includes(k)) throw new Error("anchor_batch_input: unknown leaf kind");
  return k as AnchorLeafKind;
};

/**
 * One real leaf of a built tree (ADR-023 §2.2), as `record_anchor_batch` takes it. A leaf with no
 * kind is sent as a receipt, which is how the database reads it; the worker's tree always sets it.
 */
export interface AnchorLeafInput {
  readonly kind?: AnchorLeafKind;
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
 * `record_anchor_batch` (0126, 0180): stores the batch after rebuilding every leaf (with its own
 * kind's header) and path, with its events and one send job per chain, in one statement. Returns
 * the batch id. Every leaf is sent with its `kind`, never without one. A tree that does not check
 * raises `AnchorRefused("anchor_batch_mismatch")`; nothing is stored then.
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
        kind: l.kind ?? "receipt",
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

/** An attempt of the job's (batch, chain) that is not final (0125), as `anchor_job_input` lists it. */
export interface AnchorOpenAttempt {
  readonly attemptId: string;
  readonly attempt: number;
  readonly fromAddress: string;
  /** The hash (Base) or signature (Solana) the attempt recorded before the send. */
  readonly txId: string;
  /** Base only; null on Solana. */
  readonly nonce: bigint | null;
  /** Solana only; null on Base. */
  readonly lastValidBlockHeight: bigint | null;
  /** The start of the 24-hour clock of `unknown` (§5.3 item 4). */
  readonly recordedAt: Date;
  /** Null when the send never marked it as gone out (a crash between recording and sending). */
  readonly sentAt: Date | null;
  /** The state of the latest event about this attempt (`sent`, `unknown`), or null when none. */
  readonly lastState: string | null;
}

/** What a send or check job reads first (`anchor_job_input`, 0135). */
export interface AnchorJobInput {
  readonly chain: string;
  /** The record's period, `YYYY-MM-DD` (ADR-023 §5.1). */
  readonly period: string;
  readonly treeSize: number;
  /** 32 bytes. */
  readonly root: Uint8Array;
  /** The (batch, chain) is anchored already: nothing to send or read. */
  readonly anchored: boolean;
  /** Oldest first; empty when there is none. */
  readonly attempts: readonly AnchorOpenAttempt[];
}

const dateOf = (fn: string, v: string): Date => {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new Error(`${fn}: unexpected column type`);
  return d;
};

const bigintOrNull = (fn: string, v: unknown): bigint | null => {
  const s = textOrNull(fn, v);
  if (s === null) return null;
  if (!/^-?[0-9]+$/.test(s)) throw new Error(`${fn}: unexpected column type`);
  return BigInt(s);
};

/**
 * `anchor_job_input` (0135): the claimed send or check job's batch fields and its (batch, chain)'s
 * attempts that are not final. A build job is refused (`AnchorDbError` 23514); a claim that is
 * gone is `AnchorDbError` 55P03.
 */
export async function anchorJobInput(db: Db, claim: AnchorClaim): Promise<AnchorJobInput> {
  const fn = "anchor_job_input";
  const r = await call(fn, () =>
    db.execute(
      sql`select chain, period::text as period, tree_size, root, anchored, attempt_id::text as attempt_id,
            attempt, from_address, tx_id, nonce::text as nonce,
            last_valid_block_height::text as last_valid_block_height,
            to_json(recorded_at) #>> '{}' as recorded_at, to_json(sent_at) #>> '{}' as sent_at,
            last_state
            from anchor_job_input(${claim.jobId}::uuid, ${claim.claimToken}::uuid)`,
    ),
  );
  const rows = rowsOf(r);
  const first = rows[0];
  if (first === undefined) throw new Error(`${fn}: no batch row`);
  const size = first.tree_size;
  const root = first.root;
  if (
    typeof size !== "number" ||
    !(root instanceof Uint8Array) ||
    typeof first.anchored !== "boolean"
  )
    throw new Error(`${fn}: unexpected column type`);
  return {
    chain: text(fn, first.chain),
    period: text(fn, first.period),
    treeSize: size,
    root: new Uint8Array(root),
    anchored: first.anchored,
    attempts: rows
      .filter((x) => x.attempt_id !== null)
      .map((x) => {
        const sent = textOrNull(fn, x.sent_at);
        if (typeof x.attempt !== "number") throw new Error(`${fn}: unexpected column type`);
        return {
          attemptId: text(fn, x.attempt_id),
          attempt: x.attempt,
          fromAddress: text(fn, x.from_address),
          txId: text(fn, x.tx_id),
          nonce: bigintOrNull(fn, x.nonce),
          lastValidBlockHeight: bigintOrNull(fn, x.last_valid_block_height),
          recordedAt: dateOf(fn, text(fn, x.recorded_at)),
          sentAt: sent === null ? null : dateOf(fn, sent),
          lastState: textOrNull(fn, x.last_state),
        };
      }),
  };
}

const quantity = (n: bigint | null): string | null => (n === null ? null : n.toString());

/**
 * `anchor_next_nonce` (0125): the Base nonce the claimed send job's attempt must use, from the
 * database (the next after the last Levyrail recorded for the address), or `finalizedNonce` when
 * none is recorded (§5.3 item 7).
 */
export async function anchorNextNonce(
  db: Db,
  claim: AnchorClaim,
  address: string,
  finalizedNonce: bigint,
): Promise<bigint> {
  const fn = "anchor_next_nonce";
  const r = await call(fn, () =>
    db.execute(
      sql`select anchor_next_nonce(${claim.jobId}::uuid, ${claim.claimToken}::uuid, ${address},
            ${quantity(finalizedNonce)}::bigint)::text as n`,
    ),
  );
  const n = bigintOrNull(fn, rowsOf(r)[0]?.n ?? null);
  if (n === null) throw new Error(`${fn}: no nonce`);
  return n;
}

/** What the send job records before it sends (§5.3 item 1, rule 5). */
export interface AnchorAttemptRecord {
  readonly fromAddress: string;
  /** The signed transaction's bytes, exactly what is then sent. */
  readonly rawTx: Uint8Array;
  /** The hash (Base) or signature (Solana). */
  readonly txId: string;
  /** Base: the nonce and the nonce read at `finalized`; both null on Solana. */
  readonly nonce: bigint | null;
  readonly finalizedNonce: bigint | null;
  /** Solana: the blockhash and its last valid block height; both null on Base. */
  readonly recentBlockhash: string | null;
  readonly lastValidBlockHeight: bigint | null;
}

/**
 * `record_anchor_attempt` (0125): the attempt, before the send, as the claimed send job's (batch,
 * chain). Returns the attempt's id. Its refusals (`LRA01` to `LRA05`) are `AnchorRefused`.
 */
export async function recordAnchorAttempt(
  db: Db,
  claim: AnchorClaim,
  a: AnchorAttemptRecord,
): Promise<string> {
  const fn = "record_anchor_attempt";
  const r = await call(fn, () =>
    db.execute(
      sql`select record_anchor_attempt(${claim.jobId}::uuid, ${claim.claimToken}::uuid,
            ${a.fromAddress}, ${Buffer.from(a.rawTx)}::bytea, ${a.txId},
            ${quantity(a.nonce)}::bigint, ${quantity(a.finalizedNonce)}::bigint,
            ${a.recentBlockhash}, ${quantity(a.lastValidBlockHeight)}::bigint)::text as id`,
    ),
  );
  return text(fn, rowsOf(r)[0]?.id ?? null);
}

/**
 * The reads an outcome stores (§6.1): `block` an integer (block number or slot), `block_time` and
 * `read_at` UTC timestamps, `sources` two distinct labels (never a URL), `tx_id` the attempt's own;
 * a number is a safe integer (a block or slot), checked before the call, so none loses precision;
 * on Base `block_hash`, and `receipt_status` 0 for a reverted transaction. `expired` stores
 * `finalized_block_height`, `signature_found` false and `sources`. The database checks each shape.
 */
export type AnchorEvidence = Readonly<
  Record<string, string | number | boolean | readonly string[]>
>;

/** One row of the table of ADR-023 §6.1 (`record_anchor_state`, 0128). */
export type AnchorStateRecord =
  // the send job
  | { readonly state: "sent"; readonly attemptId: string; readonly sent: boolean }
  | { readonly state: "pending"; readonly reason: "insufficient_funds" | "fee_cap" }
  | {
      readonly state: "failed";
      readonly reason: "nonce_consumed";
      readonly fromAddress: string;
      readonly attemptId?: never;
    }
  // the check job
  | {
      readonly state: "anchored";
      readonly attemptId: string;
      readonly evidence: AnchorEvidence;
      readonly feePaid: bigint;
    }
  | { readonly state: "expired"; readonly attemptId: string; readonly evidence: AnchorEvidence }
  | {
      readonly state: "failed";
      readonly reason: null;
      readonly attemptId: string;
      readonly evidence: AnchorEvidence;
      readonly feePaid: bigint;
    }
  | {
      readonly state: "failed";
      readonly reason: "nonce_consumed";
      readonly attemptId: string;
      readonly fromAddress?: never;
    }
  | {
      readonly state: "unknown";
      readonly reason: null | "not_found" | "sources_disagree";
      readonly attemptId: string;
    };

/**
 * `record_anchor_state` (0128): one event of the claimed job's (batch, chain), with its attempt
 * update and its jobs, in one transaction (rule 3). Returns the event's `seq`. Anything outside the
 * table of §6.1 is `AnchorDbError` 23514 and writes nothing.
 */
export async function recordAnchorState(
  db: Db,
  claim: AnchorClaim,
  s: AnchorStateRecord,
): Promise<number> {
  const fn = "record_anchor_state";
  const reason = "reason" in s ? s.reason : null;
  const attempt = "attemptId" in s ? s.attemptId : null;
  const from = "fromAddress" in s ? s.fromAddress : null;
  const sent = s.state === "sent" ? s.sent : null;
  if ("evidence" in s)
    for (const v of Object.values(s.evidence))
      if (typeof v === "number" && !Number.isSafeInteger(v))
        throw new TypeError(`${fn}: an evidence number is a safe integer`);
  const evidence = "evidence" in s ? JSON.stringify(s.evidence) : null;
  const fee = "feePaid" in s ? s.feePaid.toString() : null;
  const r = await call(fn, () =>
    db.execute(
      sql`select record_anchor_state(${claim.jobId}::uuid, ${claim.claimToken}::uuid, ${s.state},
            ${reason}, ${attempt}::uuid, ${from}, ${sent}::boolean, ${evidence}::jsonb,
            ${fee}::bigint) as seq`,
    ),
  );
  const seq = rowsOf(r)[0]?.seq;
  if (typeof seq !== "number") throw new Error(`${fn}: unexpected column type`);
  return seq;
}

/**
 * `record_anchor_timestamp_attempt` (0164, ADR-035 §3.2, §4): the request to the timestamp
 * authority, recorded before it is sent, as the claimed `anchor_timestamp` job's batch. `nonce` is
 * the request's fresh 8 bytes. Returns the attempt's number; called again after a lost reply with
 * the same claim's job and the same nonce, it returns the open attempt's number and records
 * nothing. Refusals: `anchor_timestamp_stamped` (nothing more to ask), `anchor_timestamp_open`
 * (another nonce or job while an attempt is open: settle it, `AnchorRefused.attempt`, first) and
 * `anchor_timestamp_series_done` (5 in the series: the job ends).
 */
export async function recordAnchorTimestampAttempt(
  db: Db,
  claim: AnchorClaim,
  nonce: Uint8Array,
): Promise<number> {
  const fn = "record_anchor_timestamp_attempt";
  if (nonce.length !== 8) throw new TypeError(`${fn}: the nonce is 8 bytes`);
  const r = await call(fn, () =>
    db.execute(
      sql`select record_anchor_timestamp_attempt(${claim.jobId}::uuid, ${claim.claimToken}::uuid,
            ${Buffer.from(nonce)}::bytea) as n`,
    ),
  );
  const n = rowsOf(r)[0]?.n;
  if (typeof n !== "number") throw new Error(`${fn}: unexpected column type`);
  return n;
}

/** The reasons of ADR-035 §3.3 for an answer that was checked and not stored. */
export type AnchorTimestampRejected =
  | "tsa_refused"
  | "malformed_token"
  | "imprint_mismatch"
  | "nonce_mismatch"
  | "policy_mismatch"
  | "time_out_of_range"
  | "no_signed_attributes"
  | "bad_content_type"
  | "weak_digest"
  | "digest_mismatch"
  | "signer_cert_mismatch"
  | "bad_signature"
  | "bad_eku"
  | "untrusted_tsa";

/** How an attempt ended (ADR-035 §3.3, §4). */
export type AnchorTimestampOutcome =
  | {
      readonly outcome: "stamped";
      /** The checked token's DER, 1 byte to 16 KiB. */
      readonly token: Uint8Array;
      /**
       * `TSTInfo.genTime` at the precision the token gives (§3.3 6), as RFC 3339 UTC:
       * `YYYY-MM-DDTHH:MM:SS[.f]Z` with 1 to 6 fraction digits. A `Date` would cut it to
       * milliseconds (a `.0004` read as no fraction); more than microseconds is refused, as the
       * column cannot keep it.
       */
      readonly genTime: string;
      /** The signer's subject, RFC 4514, escaped to printable ASCII, at most 256 characters. */
      readonly tsa: string;
    }
  | { readonly outcome: "rejected"; readonly reason: AnchorTimestampRejected }
  | { readonly outcome: "unknown"; readonly reason: "timeout" | "network" };

const GEN_TIME = /^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.[0-9]{1,6})?Z$/;

/** RFC 3339 UTC, 1 to 6 fraction digits or none, a real calendar time (no leap second). */
function isGenTime(v: unknown): v is string {
  const m = typeof v === "string" ? GEN_TIME.exec(v) : null;
  if (m === null) return false;
  const d = new Date(`${m[1]}Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 19) === m[1];
}

/** The batch's stamp state after a settle (§3.4): `pending` means a retry is queued. */
export type AnchorTimestampState = "pending" | "stamped" | "failed";

/**
 * `settle_anchor_timestamp` (0164): the outcome of the claimed job's open attempt, its state event
 * and the job (done, or deferred 5, 15, 60 or 240 minutes) in one transaction (rule 3). Anything
 * outside §4's closed sets, or a stamped `token` that does not hold sha256 of the batch's root, is
 * `AnchorDbError` 23514 and writes nothing. A `genTime` before the batch was built, more than 10
 * minutes after the database's clock or more than 10 minutes before the attempt was recorded is
 * `AnchorRefused("anchor_timestamp_time_out_of_range")` (LRA14, checked after every input check)
 * and writes nothing either. Either refusal leaves the attempt open: a stamped settle
 * refused for its `genTime` is settled again as `rejected`, `time_out_of_range`. Only the job that recorded the
 * attempt settles it freely; another job of the batch may settle it only as `unknown`, `timeout`,
 * 60 s after it was recorded (else `AnchorRefused("anchor_timestamp_not_yours")`). A `genTime`
 * that is not RFC 3339 UTC with at most 6 fraction digits, or not a calendar time, is a
 * `TypeError` and nothing is sent; it goes to the database as text, every digit kept.
 */
export async function settleAnchorTimestamp(
  db: Db,
  claim: AnchorClaim,
  attempt: number,
  o: AnchorTimestampOutcome,
): Promise<AnchorTimestampState> {
  const fn = "settle_anchor_timestamp";
  const stamped = o.outcome === "stamped";
  if (stamped && !isGenTime(o.genTime))
    throw new TypeError(`${fn}: genTime is RFC 3339 UTC, at most microseconds`);
  const r = await call(fn, () =>
    db.execute(
      sql`select settle_anchor_timestamp(${claim.jobId}::uuid, ${claim.claimToken}::uuid,
            ${attempt}::integer, ${o.outcome}, ${stamped ? null : o.reason},
            ${stamped ? Buffer.from(o.token) : null}::bytea,
            ${stamped ? o.genTime : null}::text::timestamptz, ${stamped ? o.tsa : null}) as s`,
    ),
  );
  const st = rowsOf(r)[0]?.s;
  if (st !== "pending" && st !== "stamped" && st !== "failed")
    throw new Error(`${fn}: unknown state`);
  return st;
}

/**
 * `enqueue_anchor_timestamp` (0165, ADR-035 §4 Jobs): under the claimed build job, queues the
 * `anchor_timestamp` job of a batch that job built. Called with the id `recordAnchorBatch`
 * returned, in one transaction with it (pass the transaction as `db`), so both commit or neither.
 * The database accepts any batch this job row ever built (the build job is one row, claimed again
 * each day), so the same transaction is the caller's duty, not checked by SQL.
 * Returns the new job's id. A batch of another build job, or one that already has a timestamp job
 * or attempt, is `AnchorRefused("anchor_timestamp_enqueue_refused")` with `detail`
 * `not_this_build` or `already_asked`; nothing is written then.
 */
export async function enqueueAnchorTimestamp(
  db: Db,
  claim: AnchorClaim,
  batchId: string,
): Promise<string> {
  const fn = "enqueue_anchor_timestamp";
  const r = await call(fn, () =>
    db.execute(
      sql`select enqueue_anchor_timestamp(${claim.jobId}::uuid, ${claim.claimToken}::uuid,
            ${batchId}::uuid)::text as id`,
    ),
  );
  return text(fn, rowsOf(r)[0]?.id ?? null);
}

/** What the claimed `anchor_timestamp` job asks the authority for (`anchor_timestamp_input`, 0165). */
export interface AnchorTimestampInput {
  /** The batch's root, 32 bytes: the message of the request is its SHA-256 (§3.1). */
  readonly root: Uint8Array;
  /** The batch's `built_at`, to the millisecond. */
  readonly builtAt: Date;
  /** The same, exactly: microseconds since the epoch, for the check of §3.3 6. */
  readonly builtAtMicros: bigint;
  /** The batch's attempt that is not settled yet (at most one), or null. */
  readonly openAttempt: { readonly attempt: number; readonly nonce: Uint8Array } | null;
}

/**
 * `anchor_timestamp_input` (0165): the claimed `anchor_timestamp` job's batch root and `built_at`,
 * and its open attempt, which the job settles before it asks again. A job of another kind is
 * `AnchorDbError` 23514; a claim that is gone is `AnchorDbError` 55P03.
 */
export async function anchorTimestampInput(
  db: Db,
  claim: AnchorClaim,
): Promise<AnchorTimestampInput> {
  const fn = "anchor_timestamp_input";
  const r = await call(fn, () =>
    db.execute(
      sql`select root, to_json(built_at) #>> '{}' as built_at,
            ((extract(epoch from built_at) * 1000000)::bigint)::text as built_at_us,
            open_attempt, open_nonce
            from anchor_timestamp_input(${claim.jobId}::uuid, ${claim.claimToken}::uuid)`,
    ),
  );
  const x = rowsOf(r)[0];
  if (x === undefined) throw new Error(`${fn}: no batch row`);
  const micros = bigintOrNull(fn, x.built_at_us);
  if (!(x.root instanceof Uint8Array) || micros === null) throw new Error(`${fn}: unexpected column type`); // prettier-ignore
  let openAttempt: AnchorTimestampInput["openAttempt"] = null;
  if (x.open_attempt !== null) {
    if (typeof x.open_attempt !== "number" || !(x.open_nonce instanceof Uint8Array))
      throw new Error(`${fn}: unexpected column type`);
    openAttempt = { attempt: x.open_attempt, nonce: new Uint8Array(x.open_nonce) };
  }
  return {
    root: new Uint8Array(x.root),
    builtAt: dateOf(fn, text(fn, x.built_at)),
    builtAtMicros: micros,
    openAttempt,
  };
}
