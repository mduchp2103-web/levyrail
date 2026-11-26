import { claimJobs } from "@levyrail/db";
import {
  type WorkerDeps,
  WORKER_KINDS,
  assertJobBudget,
  enoughLeaseLeft,
  runDispatch,
  runReconcile,
} from "./run.js";

export interface LoopSettings {
  readonly leaseSeconds: number;
  readonly pollMs: number;
  readonly batch: number;
}

/** Resolves after `ms`, or at once when `signal` aborts. */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

/**
 * The worker loop (LEV-003 spec §1). Polls `claim_jobs` for the kinds it runs; each job runs
 * phase by phase with no transaction open during a CMS call.
 *
 * Stopping (SIGTERM → `signal` aborts): a job already running finishes, so a recorded attempt
 * always gets its T2 and is never abandoned mid-way; jobs claimed in the same batch but not yet
 * started are left alone, and their leases expire (ADR-001a §3: no attempt → the same dispatch
 * is handed out again). No new claim is made after the signal.
 */
export async function runLoop(
  deps: WorkerDeps,
  settings: LoopSettings,
  signal: AbortSignal,
  wait: (ms: number, signal: AbortSignal) => Promise<void> = pause,
): Promise<{ readonly jobs: number }> {
  assertJobBudget(deps, settings.leaseSeconds);
  let jobs = 0;
  // A function, so the check reads the signal now (it can abort while a job runs).
  const stopped = () => signal.aborted;
  while (!stopped()) {
    const claimedAt = deps.now();
    const claimed = await claimJobs(
      deps.db,
      claimedAt,
      settings.leaseSeconds,
      settings.batch,
      WORKER_KINDS,
    );
    for (const job of claimed) {
      if (stopped()) break;
      // Not enough lease left for this job: leave it untouched; it is handed out again when the
      // lease ends (no attempt was made).
      if (!enoughLeaseLeft(deps, claimedAt, settings.leaseSeconds)) continue;
      if (job.kind === "dispatch") await runDispatch(deps, job);
      else await runReconcile(deps, job);
      jobs++;
    }
    if (claimed.length === 0) await wait(settings.pollMs, signal);
  }
  return { jobs };
}
