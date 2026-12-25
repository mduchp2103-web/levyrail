import {
  AnchorDbError,
  type AnchorJob,
  AnchorRefused,
  type Db,
  anchorJobInput,
  anchorNextNonce,
  deferAnchorJob,
  finishAnchorJob,
  recordAnchorAttempt,
  recordAnchorState,
} from "@levyrail/db";

/**
 * The send job (ADR-023 §5.3 items 1, 2, 5, 6 and 7; §6.1): one anchor record, on one chain, for
 * one batch. Rule 5 in full: the attempt is recorded, with the signed bytes, before the bytes are
 * sent, they are sent once, and an outcome that is not known is left to the check job, which only
 * reads.
 *
 * 1. `anchor_job_input`. Anchored already: the job ends. An attempt that is not final: this job
 *    was handed out again after recording it, so it records `sent` with `sent` false on the latest
 *    one and never sends (rule 5); a refusal of that `sent` (the attempt has an event already)
 *    only ends the job.
 * 2. The balance, then the fee (items 5 and 6), before anything else is read: below the floor is
 *    `pending` / `insufficient_funds` with an `anchor_wallet_low` alert, above the cap is
 *    `pending` / `fee_cap` with an alert; the database defers the job by 6 hours. A deferral
 *    therefore never uses a nonce or a blockhash.
 * 3. Base: the nonce read at `finalized`, and the next one from the database (item 7). Then the
 *    sender signs (on Solana with a fresh `finalized` blockhash) and the attempt is recorded.
 *    - `anchor_key_nonce_ahead`: something else used the key. A key alert, and `failed` /
 *      `nonce_consumed` in its own transaction; nothing is sent until a person clears it.
 *    - `anchor_key_alert` (not cleared yet) and `anchor_address_busy` (an earlier Base attempt
 *      from the address is not final): nothing is sent; the job waits 1 hour and 5 minutes.
 *    - `anchor_nonce_stale` (a concurrent record or a stale read): read again in a minute.
 * 4. The send: once, to one source. Its answer only sets `sent_at`: with an answer `sent` true,
 *    without one (an error or a time-out) `sent` false. Either way the check job reads the chain.
 *    If recording `sent` fails, the job is handed out again and step 1 records it.
 *
 * Log lines are fixed: the chain, the outcome and the reason; never a key, a raw transaction, a
 * URL or a claim token.
 */

/** The record of §5.1, as the batch holds it. */
export interface AnchorRecordFields {
  /** `YYYY-MM-DD`. */
  readonly period: string;
  readonly treeSize: number;
  /** 32 bytes. */
  readonly root: Uint8Array;
}

/** A signed anchor transaction, before it is recorded. */
export interface SignedAnchorAttempt {
  readonly rawTx: Uint8Array;
  /** The hash (Base) or signature (Solana). */
  readonly txId: string;
  /** Solana only. */
  readonly recentBlockhash: string | null;
  readonly lastValidBlockHeight: bigint | null;
}

/**
 * One chain's sending side: the anchor key, the `anchor_send` port and its limits, built at
 * start-up from the environment (§5.1, §5.4). Every amount is a `bigint` in the chain's smallest
 * unit (rule 1).
 */
export interface AnchorChainSender {
  /** CAIP-2. */
  readonly chain: string;
  readonly family: "evm" | "solana";
  /** The anchor address, in the form the database records it. */
  readonly address: string;
  /** `LEVYRAIL_ANCHOR_MIN_BALANCE_<CHAIN>`. */
  readonly minBalance: bigint;
  balance(): Promise<bigint>;
  /** Whether the estimated fee of one record is within the configured cap (item 6). */
  feeWithinCap(): Promise<boolean>;
  /** Base: the address's nonce at `finalized`, the same on both sources; Solana: null. */
  finalizedNonce(): Promise<bigint | null>;
  /** Builds and signs the record of §5.1; a Base nonce is given, Solana reads its blockhash. */
  sign(record: AnchorRecordFields, nonce: bigint | null): Promise<SignedAnchorAttempt>;
  /**
   * Sends the recorded bytes, once. Resolves only on the node's acceptance (its success answer,
   * the transaction's own hash or signature); throws on anything else: no answer, a timeout, a
   * non-2xx, a malformed answer, or a JSON-RPC error such as "already known" or "nonce too low".
   * A throw is never a known no-send: the job records the attempt as sent without an answer and
   * never calls send again for it (rule 5); the check job reads the chain. Bounded in time.
   */
  send(signed: SignedAnchorAttempt): Promise<void>;
}

export interface AnchorSendDeps {
  /** The configured chains' senders; a chain without one is turned off (§5.1). */
  readonly senders: ReadonlyMap<string, AnchorChainSender>;
  readonly log: (line: string) => void;
}

/**
 * A signer that did not sign (ADR-023a §3): its service unreachable or slow (`signer_unavailable`),
 * a refusal by its policy (`signer_refused`), or an answer the send path's guard refuses
 * (`signer_mismatch`). Nothing is recorded or sent; the job waits and asks again, with the same
 * nonce, after `signerRetryMs`.
 */
export class AnchorSignerError extends Error {
  constructor(readonly code: "signer_mismatch" | "signer_refused" | "signer_unavailable") {
    super(`anchor signer: ${code}`);
    this.name = "AnchorSignerError";
  }
}

/** The wait after a signer error: 1 minute, doubling per claim of the job, at most 1 hour (ADR-019 §2.5). */
export const signerRetryMs = (claims: number): number =>
  Math.min(3_600_000, 60_000 * 2 ** Math.min(6, Math.max(0, claims - 1)));

export type AnchorSendOutcome =
  | AnchorSignerError["code"]
  | "anchored_already"
  | "reclaimed"
  | "chain_off"
  | "insufficient_funds"
  | "fee_cap"
  | "nonce_consumed"
  | "key_alert"
  | "address_busy"
  | "nonce_stale"
  | "sent"
  | "sent_unknown"
  | "stopped";

export const ANCHOR_CHAIN_OFF_RETRY_MS = 6 * 3_600_000;
export const ANCHOR_KEY_ALERT_RETRY_MS = 3_600_000;
export const ANCHOR_ADDRESS_BUSY_RETRY_MS = 5 * 60_000;
export const ANCHOR_NONCE_STALE_RETRY_MS = 60_000;

/**
 * `stopped()` turns true once the loop is told to stop. It is checked again after the sign, which
 * can take seconds with a remote signer (ADR-023a): a signature that is not recorded commits to
 * nothing and is free to make again, but one recorded during the stop wait could be cut between
 * its record and its send, and on Base such an attempt needs a person (rule 5). So nothing is
 * recorded once the loop is stopping; the job stays claimed and is handed out again when its
 * lease ends.
 */
export async function runAnchorSend(
  db: Db,
  deps: AnchorSendDeps,
  job: AnchorJob,
  now: () => Date,
  stopped: () => boolean = () => false,
): Promise<AnchorSendOutcome> {
  if (job.kind !== "anchor_send") throw new Error("runAnchorSend: not an anchor_send job");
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
  const open = input.attempts.at(-1);
  if (open !== undefined) {
    try {
      await recordAnchorState(db, claim, { state: "sent", attemptId: open.attemptId, sent: false });
    } catch (err) {
      if (!(err instanceof AnchorDbError && err.code === "23514")) throw err;
      await finishAnchorJob(db, claim);
    }
    line("anchor_send_reclaimed");
    return "reclaimed";
  }
  const sender = deps.senders.get(chain);
  if (sender === undefined) {
    line("anchor_alert reason=anchor_chain_off");
    await later(ANCHOR_CHAIN_OFF_RETRY_MS);
    return "chain_off";
  }
  if ((await sender.balance()) < sender.minBalance) {
    line("anchor_alert reason=anchor_wallet_low");
    await recordAnchorState(db, claim, { state: "pending", reason: "insufficient_funds" });
    return "insufficient_funds";
  }
  if (!(await sender.feeWithinCap())) {
    line("anchor_alert reason=anchor_fee_cap");
    await recordAnchorState(db, claim, { state: "pending", reason: "fee_cap" });
    return "fee_cap";
  }
  let nonce: bigint | null = null;
  let finalized: bigint | null = null;
  if (sender.family === "evm") {
    finalized = await sender.finalizedNonce();
    if (finalized === null) throw new Error("runAnchorSend: no finalized nonce on an EVM chain");
    nonce = await anchorNextNonce(db, claim, sender.address, finalized);
  }
  const record = { period: input.period, treeSize: input.treeSize, root: input.root };
  if (stopped()) {
    // nothing signed or recorded yet: the job is handed out again
    line("anchor_send_stopped");
    return "stopped";
  }
  let signed: SignedAnchorAttempt;
  try {
    signed = await sender.sign(record, nonce);
  } catch (err) {
    if (!(err instanceof AnchorSignerError)) throw err;
    // no state, no event, no reason code: an alert, and the same request again later
    line(`anchor_alert reason=anchor_${err.code}`);
    await later(signerRetryMs(job.claims));
    return err.code;
  }
  if (stopped()) {
    // signed but not recorded: nothing is committed; the job is handed out again (rule 5)
    line("anchor_send_stopped");
    return "stopped";
  }
  let attemptId: string;
  try {
    attemptId = await recordAnchorAttempt(db, claim, {
      fromAddress: sender.address,
      rawTx: signed.rawTx,
      txId: signed.txId,
      nonce,
      finalizedNonce: finalized,
      recentBlockhash: signed.recentBlockhash,
      lastValidBlockHeight: signed.lastValidBlockHeight,
    });
  } catch (err) {
    if (!(err instanceof AnchorRefused)) throw err;
    switch (err.refusal) {
      case "anchor_key_nonce_ahead":
        line("anchor_alert reason=anchor_key_nonce_ahead");
        await recordAnchorState(db, claim, {
          state: "failed",
          reason: "nonce_consumed",
          fromAddress: sender.address,
        });
        return "nonce_consumed";
      case "anchor_key_alert":
        line("anchor_send_waiting reason=anchor_key_alert");
        await later(ANCHOR_KEY_ALERT_RETRY_MS);
        return "key_alert";
      case "anchor_address_busy":
        line("anchor_send_waiting reason=anchor_address_busy");
        await later(ANCHOR_ADDRESS_BUSY_RETRY_MS);
        return "address_busy";
      case "anchor_nonce_stale":
        line("anchor_send_waiting reason=anchor_nonce_stale");
        await later(ANCHOR_NONCE_STALE_RETRY_MS);
        return "nonce_stale";
      default:
        throw err;
    }
  }
  let answered = true;
  try {
    await sender.send(signed);
  } catch {
    // whether it went out is unknown: never sent again (rule 5); the check job reads the chain
    answered = false;
  }
  await recordAnchorState(db, claim, { state: "sent", attemptId, sent: answered });
  line(answered ? "anchor_sent" : "anchor_sent_unknown");
  return answered ? "sent" : "sent_unknown";
}
