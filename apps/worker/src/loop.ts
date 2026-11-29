import { type Db, claimJobs, workerHeartbeat } from "@levyrail/db";
import { type WorkerDeps, assertJobBudget, enoughLeaseLeft, kindsFor, runJob } from "./run.js";

/** The longest the loop waits for one heartbeat write before going on to its jobs. */
export const HEARTBEAT_WAIT_MS = 2_000;

/** Who this worker process is, for `/ready` (LEV-005 §1.6). */
export interface HeartbeatSettings {
  readonly workerId: string;
  readonly releaseSha: string;
  /** The write itself; replaced only in tests. `timeoutMs` is the bound the database enforces. */
  readonly write?: (
    db: Db,
    workerId: string,
    releaseSha: string,
    timeoutMs: number,
  ) => Promise<void>;
}

export interface LoopSettings {
  readonly leaseSeconds: number;
  readonly pollMs: number;
  readonly batch: number;
  /**
   * When set, the loop records a heartbeat before a claim, at most once per `pollMs`: an idle
   * worker beats on every poll, a busy one about once per interval.
   */
  readonly heartbeat?: HeartbeatSettings;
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
  let lastBeat: number | undefined;
  // True while a heartbeat write has not settled. Single flight: no second write is started
  // meanwhile, so a stalled write costs one connection, never one per poll.
  let beating = false;
  while (!stopped()) {
    const hb = settings.heartbeat;
    if (hb !== undefined && !beating) {
      const at = deps.now().getTime();
      // At most once per pollMs; a clock that stepped backwards beats again at once.
      if (lastBeat === undefined || at - lastBeat >= settings.pollMs || at < lastBeat) {
        lastBeat = at;
        // The heartbeat is information for /ready, never a gate: a failed write must not keep
        // the worker from its jobs, and neither must one that never returns. The loop waits
        // for it at most `bound`, and at once stops waiting on the stop signal; the database
        // ends the statement itself after the same bound (statement and lock timeouts), which
        // frees its connection. The next poll after it settled tries again.
        const bound = Math.min(settings.pollMs, HEARTBEAT_WAIT_MS);
        const settled = new AbortController();
        beating = true;
        const write = (hb.write ?? workerHeartbeat)(deps.db, hb.workerId, hb.releaseSha, bound)
          .catch(() => undefined)
          .finally(() => {
            beating = false;
            settled.abort();
          });
        await Promise.race([write, pause(bound, AbortSignal.any([signal, settled.signal]))]);
        // The signal may have arrived during the write: no claim after it.
        if (stopped()) break;
      }
    }
    // Taken after the heartbeat, so the lease of this claim starts now.
    const claimedAt = deps.now();
    const claimed = await claimJobs(
      deps.db,
      claimedAt,
      settings.leaseSeconds,
      settings.batch,
      kindsFor(deps),
    );
    for (const job of claimed) {
      if (stopped()) break;
      // Not enough lease left for this job: leave it untouched; it is handed out again when the
      // lease ends (no attempt was made).
      if (!enoughLeaseLeft(deps, claimedAt, settings.leaseSeconds)) continue;
      await runJob(deps, job);
      jobs++;
    }
    if (claimed.length === 0) await wait(settings.pollMs, signal);
  }
  return { jobs };
}
