/**
 * The verify-only pass (ADR-032 §3.4): claims due read jobs of `verifications` and runs each with
 * `runVerificationJob`. Reads only: a job cut off by a stop, or whose record failed, is handed out
 * again when its lease ends and read again; nothing is ever written to a provider (rule 5).
 */
import type { AdapterRegistry } from "@levyrail/actions-core";
import { type Db, claimVerificationJobs } from "@levyrail/db";
import { errorLabel } from "../error-label.js";
import { type VerifyOnlyDeps, runVerificationJob } from "./verify-only.js";

/** At most this many jobs per pass; the next pass starts within one poll. */
export const VERIFY_PASS_BATCH = 10;
/** Jobs read at once in a pass: one org's slow provider does not hold every other org's reads. */
export const VERIFY_PASS_LANES = 3;
/**
 * The lease of one job, claimed just before it is read: at least the worker's own lease (which
 * config.ts keeps at three CMS deadlines or more), within `claim_verification_job`'s 1–600.
 */
export const VERIFY_LEASE_SECONDS = 120;
/** On stop, the loop waits this long for the pass in flight: a cut-off read is simply read again. */
export const VERIFY_STOP_WAIT_MS = 10_000;

/** The lease of a verify-only job for a worker whose own lease is `workerLeaseSeconds`. */
export const verifyLeaseSeconds = (workerLeaseSeconds: number): number =>
  Math.min(600, Math.max(VERIFY_LEASE_SECONDS, Math.ceil(workerLeaseSeconds)));

export interface VerifyPassDeps {
  readonly registry: AdapterRegistry;
  readonly port: VerifyOnlyDeps["port"];
  readonly batch?: number;
  readonly lanes?: number;
  readonly leaseSeconds?: number;
  readonly now?: () => Date;
  /** A failed job, by class and SQLSTATE only: an error's message can carry a tenant's text. */
  readonly log?: (line: string) => void;
}

/**
 * Reads up to `batch` jobs in `lanes` lanes; the number of jobs recorded. Each lane claims one job
 * at a time, just before reading it, so every read starts with its whole lease (never a job of a
 * batch read after the lease that covered the batch ended). No new job is claimed once `stopped()`.
 * A failed claim ends the pass (the loop reports it); a failed job is logged and the lane goes on.
 */
export async function runVerifyPass(
  deps: VerifyPassDeps,
  db: Db,
  stopped: () => boolean,
): Promise<number> {
  const max = deps.batch ?? VERIFY_PASS_BATCH;
  const lease = deps.leaseSeconds ?? VERIFY_LEASE_SECONDS;
  const run: VerifyOnlyDeps = {
    db,
    registry: deps.registry,
    port: deps.port,
    ...(deps.now === undefined ? {} : { now: deps.now }),
  };
  let started = 0;
  let done = 0;
  const lane = async (): Promise<void> => {
    while (!stopped() && started < max) {
      started += 1;
      const [job] = await claimVerificationJobs(db, 1, lease);
      if (job === undefined) return;
      try {
        await runVerificationJob(run, job);
        done += 1;
      } catch (e) {
        // The other lanes and this lane's next job still run; this job is read again after its
        // lease, up to the claim limit of `claim_verification_job`.
        deps.log?.(`verify-only: job failed class=${errorLabel(e)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, deps.lanes ?? VERIFY_PASS_LANES) }, lane));
  return done;
}
