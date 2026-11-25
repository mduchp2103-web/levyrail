import { claimJobs } from "@levyrail/db";
import { type WorkerDeps, WORKER_KINDS, runDispatch, runReconcile } from "./run.js";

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
  let jobs = 0;
  // A function, so the check reads the signal now (it can abort while a job runs).
  const stopped = () => signal.aborted;
  while (!stopped()) {
    const claimed = await claimJobs(
      deps.db,
      deps.now(),
      settings.leaseSeconds,
      settings.batch,
      WORKER_KINDS,
    );
    for (const job of claimed) {
      if (stopped()) break;
      if (job.kind === "dispatch") await runDispatch(deps, job);
      else await runReconcile(deps, job);
      jobs++;
    }
    if (claimed.length === 0) await wait(settings.pollMs, signal);
  }
  return { jobs };
}
