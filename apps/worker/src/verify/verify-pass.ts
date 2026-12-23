/**
 * The verify-only pass (ADR-032 §3.4): claims due read jobs of `verifications` and runs each with
 * `runVerificationJob`. Reads only: a job cut off by a stop, or whose record failed, is handed out
 * again when its lease ends and read again; nothing is ever written to a provider (rule 5).
 */
import type { AdapterRegistry } from "@levyrail/actions-core";
import { type Db, claimVerificationJobs } from "@levyrail/db";
import { type VerifyOnlyDeps, runVerificationJob } from "./verify-only.js";

/** One pass per poll at most; the API's `sync` wait is answered within a poll or two. */
export const VERIFY_PASS_BATCH = 10;
/** Long enough for one read (its deadline) and its record, with margin. */
export const VERIFY_LEASE_SECONDS = 120;
/** On stop, the loop waits this long for the pass in flight: a cut-off read is simply read again. */
export const VERIFY_STOP_WAIT_MS = 10_000;

export interface VerifyPassDeps {
  readonly registry: AdapterRegistry;
  readonly port: VerifyOnlyDeps["port"];
  readonly batch?: number;
  readonly leaseSeconds?: number;
  readonly now?: () => Date;
  /** A failed job, by class only: an error's message can carry a tenant's text. */
  readonly log?: (line: string) => void;
}

/** Claims and runs one batch; the number of jobs recorded. No new job starts once `stopped()`. */
export async function runVerifyPass(
  deps: VerifyPassDeps,
  db: Db,
  stopped: () => boolean,
): Promise<number> {
  if (stopped()) return 0;
  const jobs = await claimVerificationJobs(
    db,
    deps.batch ?? VERIFY_PASS_BATCH,
    deps.leaseSeconds ?? VERIFY_LEASE_SECONDS,
  );
  const run: VerifyOnlyDeps = {
    db,
    registry: deps.registry,
    port: deps.port,
    ...(deps.now === undefined ? {} : { now: deps.now }),
  };
  let done = 0;
  for (const job of jobs) {
    if (stopped()) break;
    try {
      await runVerificationJob(run, job);
      done += 1;
    } catch (e) {
      // The rest of the batch still runs; this job is read again after its lease.
      deps.log?.(`verify-only: job failed class=${e instanceof Error ? e.name : typeof e}`);
    }
  }
  return done;
}
