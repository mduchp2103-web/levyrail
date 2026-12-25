// One pass of the anchoring queue (ADR-023 §3, §5.3; 0123): keep a build queued, claim due anchor
// jobs, run each by kind. A job that throws is not run again here: its claim stands until the
// lease ends, and the job handed out again starts from a read (a recorded attempt is never sent
// twice, rule 5). A line names the kind and the error class only.
import { type AnchorJob, type Db, claimAnchorJobs, queueAnchorBuild } from "@levyrail/db";
import { type AnchorBuildDeps, runAnchorBuild } from "./anchor-build-job.js";
import { type AnchorCheckDeps, runAnchorCheck } from "./anchor-check-job.js";
import type { AnchorSetup } from "./anchor-config.js";
import { type AnchorSendDeps, runAnchorSend } from "./anchor-send-job.js";
import { errorLabel } from "./error-label.js";

/** How often the loop starts a pass. Anchor jobs are due on minutes, never seconds. */
export const ANCHOR_PASS_EVERY_MS = 30_000;
/** Jobs claimed per pass. */
export const ANCHOR_PASS_BATCH = 5;
/** The lease of one claim: a build reads one day's receipts; a send or check is a few calls. */
export const ANCHOR_LEASE_SECONDS = 300;
/** A job starts only with this much of its lease left. */
export const ANCHOR_JOB_BUDGET_MS = 120_000;

export interface AnchorPassDeps {
  readonly build: AnchorBuildDeps;
  readonly send: AnchorSendDeps;
  readonly check: AnchorCheckDeps;
  readonly now: () => Date;
  readonly log: (line: string) => void;
}

/** The deps of a pass from a set-up; null when anchoring is off (no chain configured). */
export function anchorPassDeps(
  setup: AnchorSetup,
  log: (line: string) => void,
  now: () => Date = () => new Date(),
): AnchorPassDeps | null {
  if (setup.chains.length === 0) return null;
  return {
    build: { chains: setup.chains, dayBudgetMs: ANCHOR_JOB_BUDGET_MS / 2, log },
    send: { senders: setup.senders, log },
    check: { readers: setup.readers, log },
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
      // Not claimed by this pass (its kinds below); the timestamp job is wired in ADR-035 PR 3.
      return Promise.reject(new Error("anchor_timestamp_not_handled"));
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
