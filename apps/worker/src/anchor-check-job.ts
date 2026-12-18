import {
  type AnchorEvidence,
  type AnchorJob,
  type AnchorOpenAttempt,
  type Db,
  anchorJobInput,
  deferAnchorJob,
  finishAnchorJob,
  recordAnchorState,
} from "@levyrail/db";
import type { AnchorRecordFields } from "./anchor-send-job.js";

/**
 * The check job (ADR-023 §5.3 items 3, 4 and 8; §6.1): reconciliation by reading only (rule 5).
 * It reads every open attempt of its (batch, chain) on both sources, through `chain_read`, and
 * records only what the reads prove (rule 6). It never sends.
 *
 * - **Included with the record's own data:** `anchored`, with the two reads and the fee (§5.3
 *   item 8), or a transaction included with an error (Base: reverted; Solana: `meta.err` set):
 *   `failed` with the same reads and its fee; the database then queues a new send (on Solana in
 *   24 hours). After a person's replacement either attempt on the nonce may
 *   be the one included, so every open attempt is read.
 * - **Solana, never landed:** the last valid height is below `finalized` on both sources and
 *   neither knows the signature: `expired`, and the database queues a new send.
 *   A Solana transaction included with an error is never `anchored` and can no longer expire:
 *   `failed` as above (#1578), with an alert, since a well-formed memo never fails.
 * - **Base, the nonce used by something else** (on both sources, by every open attempt of it): a
 *   key alert and `failed` / `nonce_consumed`; no send follows until a person clears it.
 * - **Base, not settled 24 hours after the attempt was recorded:** `unknown` (`not_found`, or
 *   `sources_disagree`), once: an attempt already `unknown` is read again every hour, and a landing
 *   later is still `anchored`.
 * - **Anything else settles nothing:** no event; the job is put back, from 1 minute, doubling, at
 *   most 1 hour (§5.3 item 3), by the number of times it has been handed out.
 */

/** What one attempt's reads on both sources prove; the reader keeps every URL out of it. */
export type AnchorRead =
  | {
      /** Both sources have it in a block, with the record's own data (§5.1). */
      readonly outcome: "included";
      /** Base `status` 0, or Solana `meta.err` set. */
      readonly failed: boolean;
      /** The two reads of §6.1, without `tx_id`, which the job adds from the attempt. */
      readonly evidence: AnchorEvidence;
      /** The fee paid, in the chain's smallest unit (§5.3 item 8). */
      readonly feePaid: bigint;
    }
  /** Solana: `finalized_block_height` above the attempt's last valid one, signature on neither. */
  | { readonly outcome: "expired"; readonly evidence: AnchorEvidence }
  /**
   * Base: the address's nonce at `finalized` above the attempt's on both, and this transaction is
   * in no block. Also when another transaction on that nonce is (a person's cancel, ADR-023 §6.1):
   * the attempt can never land, so it ends `failed` / `nonce_consumed`.
   */
  | { readonly outcome: "nonce_used" }
  | { readonly outcome: "not_found" }
  | { readonly outcome: "sources_disagree" };

/**
 * One chain's reading side, built at start-up from the `chain_read` sources (ADR-019 §2.6). A read
 * that throws leaves the job claimed until its lease ends and nothing is recorded (rule 5: it is
 * read again by the next claim).
 */
export interface AnchorChainReader {
  readonly chain: string;
  readonly family: "evm" | "solana";
  read(attempt: AnchorOpenAttempt, record: AnchorRecordFields): Promise<AnchorRead>;
}

export interface AnchorCheckDeps {
  readonly readers: ReadonlyMap<string, AnchorChainReader>;
  readonly log: (line: string) => void;
}

export type AnchorCheckOutcome =
  | "anchored_already"
  | "nothing_open"
  | "chain_off"
  | "anchored"
  | "reverted"
  | "solana_failed"
  | "expired"
  | "nonce_consumed"
  | "unknown"
  | "reading";

const MINUTE = 60_000;
export const ANCHOR_CHECK_MAX_WAIT_MS = 60 * MINUTE;
export const ANCHOR_UNKNOWN_AFTER_MS = 24 * 60 * MINUTE;
/** A margin over the database's own 24-hour check, for a worker clock slightly ahead. */
export const ANCHOR_CLOCK_MARGIN_MS = MINUTE;
export const ANCHOR_CHECK_CHAIN_OFF_RETRY_MS = 6 * 60 * MINUTE;

/** From 1 minute, doubling with each hand-out, at most 1 hour (§5.3 item 3). */
export function checkBackoffMs(claims: number): number {
  const n = Math.max(1, Math.min(claims, 7));
  return Math.min(MINUTE * 2 ** (n - 1), ANCHOR_CHECK_MAX_WAIT_MS);
}

export async function runAnchorCheck(
  db: Db,
  deps: AnchorCheckDeps,
  job: AnchorJob,
  now: () => Date,
): Promise<AnchorCheckOutcome> {
  if (job.kind !== "anchor_check") throw new Error("runAnchorCheck: not an anchor_check job");
  const claim = { jobId: job.jobId, claimToken: job.claimToken };
  const input = await anchorJobInput(db, claim);
  const chain = input.chain;
  const line = (what: string) => {
    deps.log(`${what} chain=${chain}`);
  };
  const later = async (ms: number) => {
    await deferAnchorJob(db, claim, new Date(now().getTime() + ms));
  };
  if (input.anchored) {
    await finishAnchorJob(db, claim);
    return "anchored_already";
  }
  const latest = input.attempts.at(-1);
  if (latest === undefined) {
    await finishAnchorJob(db, claim);
    return "nothing_open";
  }
  const reader = deps.readers.get(chain);
  if (reader === undefined) {
    line("anchor_alert reason=anchor_chain_off");
    await later(ANCHOR_CHECK_CHAIN_OFF_RETRY_MS);
    return "chain_off";
  }
  const record = { period: input.period, treeSize: input.treeSize, root: input.root };
  const reads: { attempt: AnchorOpenAttempt; read: AnchorRead }[] = [];
  for (const attempt of input.attempts)
    reads.push({ attempt, read: await reader.read(attempt, record) });

  const landed = reads.find((r) => r.read.outcome === "included");
  if (landed !== undefined && landed.read.outcome === "included") {
    const { attempt, read } = landed;
    const evidence = { ...read.evidence, tx_id: attempt.txId };
    if (!read.failed) {
      await recordAnchorState(db, claim, { state: "anchored", attemptId: attempt.attemptId, evidence, feePaid: read.feePaid }); // prettier-ignore
      line("anchor_anchored");
      return "anchored";
    }
    if (reader.family === "evm") {
      await recordAnchorState(db, claim, { state: "failed", reason: null, attemptId: attempt.attemptId, evidence: { ...evidence, receipt_status: 0 }, feePaid: read.feePaid }); // prettier-ignore
      line("anchor_reverted");
      return "reverted";
    }
    await recordAnchorState(db, claim, { state: "failed", reason: null, attemptId: attempt.attemptId, evidence: { ...evidence, meta_err: true }, feePaid: read.feePaid }); // prettier-ignore
    line("anchor_alert reason=anchor_solana_failed");
    return "solana_failed";
  }

  const last = reads.at(-1)?.read;
  if (reader.family === "solana" && last?.outcome === "expired") {
    await recordAnchorState(db, claim, { state: "expired", attemptId: latest.attemptId, evidence: last.evidence }); // prettier-ignore
    line("anchor_expired");
    return "expired";
  }
  if (reader.family === "evm") {
    if (reads.every((r) => r.read.outcome === "nonce_used")) {
      await recordAnchorState(db, claim, { state: "failed", reason: "nonce_consumed", attemptId: latest.attemptId }); // prettier-ignore
      line("anchor_alert reason=anchor_nonce_consumed");
      return "nonce_consumed";
    }
    const age = now().getTime() - latest.recordedAt.getTime();
    if (age >= ANCHOR_UNKNOWN_AFTER_MS + ANCHOR_CLOCK_MARGIN_MS) {
      // `unknown` once per sending of the latest attempt: never again while it is the last event,
      // and not before the attempt was sent at all (a person's replacement not yet broadcast).
      // A person's rebroadcast writes `sent`, so if it is still not seen one more `unknown` and
      // alert follow: intended, it says the rebroadcast did not land either. The read itself is
      // never skipped, and a landing is `anchored` whatever the last event was.
      if (latest.lastState !== "unknown" && latest.lastState !== null) {
        const disagree = reads.some((r) => r.read.outcome === "sources_disagree");
        await recordAnchorState(db, claim, { state: "unknown", reason: disagree ? "sources_disagree" : "not_found", attemptId: latest.attemptId }); // prettier-ignore
        line("anchor_alert reason=anchor_unknown");
        return "unknown";
      }
      await later(ANCHOR_CHECK_MAX_WAIT_MS);
      return "reading";
    }
  }
  await later(checkBackoffMs(job.claims));
  return "reading";
}
