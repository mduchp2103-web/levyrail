// One pass of the anchoring queue (ADR-023 §3, §5.3; 0123): keep a build queued, claim due anchor
// jobs, run each by kind. A job that throws is not run again here: its claim stands until the
// lease ends, and the job handed out again starts from a read (a recorded attempt is never sent
// twice, rule 5). A line names the kind and the error class only.
import { type AnchorJob, type Db, claimAnchorJobs, queueAnchorBuild } from "@levyrail/db";
import { type AnchorBuildDeps, runAnchorBuild } from "./anchor-build-job.js";
import { type AnchorCheckDeps, runAnchorCheck } from "./anchor-check-job.js";
import type { AnchorSetup } from "./anchor-config.js";
import { type AnchorSendDeps, runAnchorSend } from "./anchor-send-job.js";
import { type AnchorTimestampDeps, runAnchorTimestamp } from "./anchor-timestamp-job.js";
import { TSA_TIMEOUT_MS, type TsaSetup } from "./anchor-tsa.js";
import { errorLabel } from "./error-label.js";

/** How often the loop starts a pass. Anchor jobs are due on minutes, never seconds. */
export const ANCHOR_PASS_EVERY_MS = 30_000;
/** Jobs claimed per pass. */
export const ANCHOR_PASS_BATCH = 5;
/**
 * The lease of one claim: a build reads one day's receipts; a send or check is a few calls; a
 * timestamp is one request, whose deadline the lease must exceed (ADR-035 §4).
 */
export const ANCHOR_LEASE_SECONDS = 300;
/** A job starts only with this much of its lease left. */
export const ANCHOR_JOB_BUDGET_MS = 120_000;
// a job may start with only the budget left, so the budget (not the lease) must outlast a
// timestamp request: otherwise a second claim could settle it unknown and pay for a second one
if (ANCHOR_JOB_BUDGET_MS <= 2 * TSA_TIMEOUT_MS || ANCHOR_LEASE_SECONDS * 1000 < ANCHOR_JOB_BUDGET_MS) throw new Error("anchor job budget too short for a timestamp request"); // prettier-ignore

export interface AnchorPassDeps {
  readonly build: AnchorBuildDeps;
  readonly send: AnchorSendDeps;
  readonly check: AnchorCheckDeps;
  readonly timestamp: AnchorTimestampDeps;
  readonly now: () => Date;
  readonly log: (line: string) => void;
}

/**
 * The deps of a pass from a set-up; null when anchoring is off (no chain configured). With `tsa`
 * the build enqueues each batch's timestamp job (ADR-035 §4 Jobs); without, it enqueues none, and
 * a timestamp job claimed anyway is deferred.
 */
export function anchorPassDeps(
  setup: AnchorSetup,
  log: (line: string) => void,
  now: () => Date = () => new Date(),
  tsa: TsaSetup | null = null,
): AnchorPassDeps | null {
  if (setup.chains.length === 0) return null;
  return {
    build: { chains: setup.chains, dayBudgetMs: ANCHOR_JOB_BUDGET_MS / 2, timestamps: tsa !== null, log }, // prettier-ignore
    send: { senders: setup.senders, log },
    check: { readers: setup.readers, log },
    timestamp: { tsa, log },
    now,
    log,
  };
}

const runOne = (
  db: Db,
  d: AnchorPassDeps,
  job: AnchorJob,
  stopped: () => boolean,
): Promise<unknown> => {
  switch (job.kind) {
    case "anchor_build":
      return runAnchorBuild(db, d.build, job, d.now);
    case "anchor_send":
      return runAnchorSend(db, d.send, job, d.now, stopped);
    case "anchor_check":
      return runAnchorCheck(db, d.check, job, d.now);
    case "anchor_timestamp":
      return runAnchorTimestamp(db, d.timestamp, job, d.now);
  }
};

/**
 * One pass: the build kept queued, then up to `ANCHOR_PASS_BATCH` due jobs, oldest first. Once
 * `stopped()` is true no further job starts: a send started during the stop wait could be cut
 * between its record and its send, and on Base such an attempt needs a person (rule 5).
 */
export async function runAnchorPass(
  db: Db,
  d: AnchorPassDeps,
  stopped: () => boolean = () => false,
): Promise<number> {
  await queueAnchorBuild(db);
  const jobs = await claimAnchorJobs(db, ANCHOR_PASS_BATCH, ANCHOR_LEASE_SECONDS, [
    "anchor_build",
    "anchor_send",
    "anchor_check",
    "anchor_timestamp",
  ]);
  let ran = 0;
  for (const job of jobs) {
    // left claimed: handed out again when the lease ends
    if (stopped()) break;
    // not enough lease left: untouched, handed out again when the lease ends
    if (job.leaseUntil.getTime() - d.now().getTime() < ANCHOR_JOB_BUDGET_MS) continue;
    try {
      await runOne(db, d, job, stopped);
      ran++;
    } catch (e) {
      d.log(`anchor_job_error kind=${job.kind} error=${errorLabel(e)}`);
    }
  }
  return ran;
}
