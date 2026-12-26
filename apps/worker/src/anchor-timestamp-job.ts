import { randomBytes } from "node:crypto";
import {
  type AnchorJob,
  AnchorRefused,
  type AnchorTimestampOutcome,
  type Db,
  anchorTimestampInput,
  deferAnchorJob,
  finishAnchorJob,
  recordAnchorTimestampAttempt,
  settleAnchorTimestamp,
} from "@levyrail/db";
import { buildTimestampRequest, checkTimestampResponse } from "@levyrail/rfc3161";
import { TSA_TIMEOUT_MS, type TsaAnswer, type TsaSetup } from "./anchor-tsa.js";

/**
 * The `anchor_timestamp` job (ADR-035 §3.2–§3.4, §4 Jobs): one request to the timestamp authority
 * for the batch's root, recorded before it is sent, checked by `@levyrail/rfc3161` (§3.3), and
 * settled; the database then ends the job or defers it to the next attempt (5, 15, 60, 240 min).
 *
 * - **No authority configured** (`LEVYRAIL_TSA_URL` unset or refused): no attempt, no call; the job
 *   is deferred by an hour, and the day stays `pending` until the URL is set again.
 * - **Too little lease left** (under `TSA_LEASE_LEFT_MS`, two request deadlines): no attempt and no
 *   call; the claim is left as it is and handed out again when its lease ends. So a request is sent
 *   only by a claim that outlives it, whoever calls the job, given a worker clock within a deadline
 *   of the database's and a record that returns within one (the anchor pass checks its own, larger
 *   budget). If either fails, the next claim settles the attempt `unknown` and asks afresh: a new
 *   request, never the same one sent again (rule 5).
 * - **An open attempt** (this job's earlier claim ended between record and settle): its request
 *   ended long ago (the claim that sent it outlived it, see above), so it is settled `unknown`
 *   (`timeout`); the database defers the job, and the next claim asks afresh with a new nonce.
 *   An attempt of another job is settled so only 60 s after it was recorded; before that the job
 *   waits (`anchor_timestamp_not_yours`).
 * - **A stamp the database refuses for its `gen_time`** (§3.3 6 to the microsecond, or more than
 *   10 minutes from the database clock or before `requested_at`; 0164's LRA14,
 *   `AnchorRefused("anchor_timestamp_time_out_of_range")`): the same attempt is settled `rejected`,
 *   `time_out_of_range`. Any other refusal, any check_violation included, is thrown.
 * - **Any other error** is thrown: the claim lapses and the job comes back to the open attempt. A
 *   database error after a granted answer loses that token: the next claim settles the attempt
 *   `unknown`, `timeout`, and asks afresh (ADR-035 §8 accepts it; the attempt is never resent).
 * - **An answer of any HTTP status** is checked as a `TimeStampResp`: the status is logged
 *   (`anchor_timestamp_http`), the body decides (§3.3 1 reads its `PKIStatus`); a body that is not
 *   one is `malformed_token`.
 * - **`db` is not an open transaction:** the attempt must be committed before the call (rule 5).
 * Lines carry the attempt, the outcome and closed codes only: never the URL, the credential, the
 * nonce or the token.
 */
export interface AnchorTimestampDeps {
  /** The authority; null when the timestamp is off. */
  readonly tsa: TsaSetup | null;
  /** Fresh CSPRNG bytes; tests only replace it to answer with a recorded token. */
  readonly random?: (n: number) => Uint8Array;
  readonly log: (line: string) => void;
}

export type AnchorTimestampRun =
  | "tsa_off"
  | "lease_short"
  | "open_settled"
  | "open_not_yours"
  | "already_stamped"
  | "series_done"
  | "pending"
  | "stamped"
  | "failed";

/** How long a job claimed with no authority waits before it looks again. */
export const TSA_OFF_RETRY_MS = 3_600_000;
/**
 * The least lease a claim must have left to record and send a request: two deadlines, the request's
 * own and one for the record before it and the settle after it.
 */
export const TSA_LEASE_LEFT_MS = 2 * TSA_TIMEOUT_MS;
/** How long a job waits for another job's open attempt to be settled as stale (60 s in SQL). */
export const OPEN_ATTEMPT_RETRY_MS = 120_000;

/** `YYYYMMDDHHMMSS[.f]Z` as RFC 3339 UTC, every fraction digit kept; null past microseconds. */
export function genTimeRfc3339(text: string): string | null {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\.\d{1,6})?Z$/.exec(text);
  return m === null ? null : `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${m[7] ?? ""}Z`;
}

export async function runAnchorTimestamp(
  db: Db,
  deps: AnchorTimestampDeps,
  job: AnchorJob,
  now: () => Date,
): Promise<AnchorTimestampRun> {
  if (job.kind !== "anchor_timestamp") throw new Error("runAnchorTimestamp: not an anchor_timestamp job"); // prettier-ignore
  const claim = { jobId: job.jobId, claimToken: job.claimToken };
  const later = (ms: number) => new Date(now().getTime() + ms);
  const tsa = deps.tsa;
  if (tsa === null) {
    deps.log("anchor_timestamp_deferred reason=tsa_off");
    await deferAnchorJob(db, claim, later(TSA_OFF_RETRY_MS));
    return "tsa_off";
  }
  const input = await anchorTimestampInput(db, claim);
  if (input.openAttempt !== null) {
    const n = input.openAttempt.attempt;
    try {
      const state = await settleAnchorTimestamp(db, claim, n, { outcome: "unknown", reason: "timeout" }); // prettier-ignore
      deps.log(`anchor_timestamp_settled attempt=${String(n)} outcome=unknown reason=timeout state=${state}`); // prettier-ignore
      if (state === "failed") deps.log("anchor_alert reason=anchor_timestamp_failed");
      return "open_settled";
    } catch (err) {
      if (!(err instanceof AnchorRefused && err.refusal === "anchor_timestamp_not_yours"))
        throw err;
      await deferAnchorJob(db, claim, later(OPEN_ATTEMPT_RETRY_MS));
      return "open_not_yours";
    }
  }

  const nonce = (deps.random ?? ((k: number) => new Uint8Array(randomBytes(k))))(8);
  // built before the attempt is recorded: a throw here leaves no open attempt behind
  const request = buildTimestampRequest({
    root: input.root,
    nonce,
    ...(tsa.policyOid === undefined ? {} : { policyOid: tsa.policyOid }),
  });
  // a claim that would end before the request does: not sent (an open attempt is settled at once only
  // because the claim that recorded it outlived its request)
  if (job.leaseUntil.getTime() - now().getTime() < TSA_LEASE_LEFT_MS) {
    deps.log("anchor_timestamp_skipped reason=lease_short");
    return "lease_short";
  }
  let attempt: number;
  try {
    attempt = await recordAnchorTimestampAttempt(db, claim, nonce);
  } catch (err) {
    if (err instanceof AnchorRefused && err.refusal === "anchor_timestamp_stamped") {
      await finishAnchorJob(db, claim);
      return "already_stamped";
    }
    if (err instanceof AnchorRefused && err.refusal === "anchor_timestamp_series_done") {
      deps.log("anchor_alert reason=anchor_timestamp_series_done");
      await finishAnchorJob(db, claim);
      return "series_done";
    }
    throw err;
  }

  const answer: TsaAnswer = await tsa.port(request);
  let outcome: AnchorTimestampOutcome;
  if (answer.kind === "unknown") {
    if (answer.error !== undefined)
      deps.log(`anchor_timestamp_network attempt=${String(attempt)} error=${answer.error}`);
    outcome = { outcome: "unknown", reason: answer.reason };
  } else if (answer.kind === "refused") {
    deps.log(`anchor_timestamp_answer_refused attempt=${String(attempt)} error=${answer.error}`);
    outcome = { outcome: "rejected", reason: "malformed_token" };
  } else {
    if (answer.status < 200 || answer.status > 299)
      deps.log(`anchor_timestamp_http attempt=${String(attempt)} status=${String(answer.status)}`);
    const checked = await checkTimestampResponse(answer.body, {
      root: input.root,
      nonce,
      ...(tsa.policyOid === undefined ? {} : { policyOid: tsa.policyOid }),
      builtAt: input.builtAt,
      now: now(),
      trustAnchorsPem: tsa.trustAnchorsPem,
    });
    if (!checked.ok) {
      // §3.3 1: the status code is logged, never stored
      if (checked.reason === "tsa_refused" && checked.status !== undefined)
        deps.log(`anchor_timestamp_tsa_status attempt=${String(attempt)} status=${String(checked.status)}`); // prettier-ignore
      outcome = { outcome: "rejected", reason: checked.reason };
    } else {
      const genTime = genTimeRfc3339(checked.genTimeText);
      // a genTime past microseconds, which the column cannot keep: its own line, never the token
      if (genTime === null) deps.log(`anchor_tsa_gen_time_precision attempt=${String(attempt)}`);
      outcome =
        genTime === null
          ? { outcome: "rejected", reason: "malformed_token" }
          : { outcome: "stamped", token: checked.token, genTime, tsa: checked.tsa };
    }
  }

  let state: Awaited<ReturnType<typeof settleAnchorTimestamp>>;
  try {
    state = await settleAnchorTimestamp(db, claim, attempt, outcome);
  } catch (err) {
    // §4: only LRA14 (gen_time before built_at, over 10 minutes past the database clock, or over 10
    // minutes before requested_at) is relabelled; any other error,
    // any 23514 included, is thrown with the attempt left open
    const outOfRange = err instanceof AnchorRefused && err.refusal === "anchor_timestamp_time_out_of_range"; // prettier-ignore
    if (!(outcome.outcome === "stamped" && outOfRange)) throw err;
    outcome = { outcome: "rejected", reason: "time_out_of_range" };
    state = await settleAnchorTimestamp(db, claim, attempt, outcome);
  }
  const reason = outcome.outcome === "stamped" ? "" : ` reason=${outcome.reason}`;
  deps.log(`anchor_timestamp_settled attempt=${String(attempt)} outcome=${outcome.outcome}${reason} state=${state}`); // prettier-ignore
  if (state === "failed") deps.log("anchor_alert reason=anchor_timestamp_failed");
  return state;
}
