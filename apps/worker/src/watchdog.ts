/**
 * The worker's watchdog: a loop that no longer moves ends the process, and the platform starts it again.
 *
 * A database connection that goes silent (no answer and no close: a path that drops packets) leaves
 * the loop waiting for an answer that cannot arrive. The database's own limits do not help, because
 * their error is lost on the same path, and nothing restarts a process that only waits. A failed
 * query is not a stall: the loop reports it and asks again, so a database that is away ends nothing.
 *
 * Ending is safe at every step, as after a crash: a job keeps its claim until the lease ends, and a
 * recorded attempt is then only read back, never sent again (hard rule 5). A message that a pass
 * beside the loop is sending at that moment stays `unknown`, as after any restart. A lock held in the
 * database for longer than the limit looks the same as a silent path, and ends the process too.
 */

/** The shortest time without progress that ends the process. */
export const STALL_MS = 300_000;
/** How often the watchdog looks. */
export const STALL_CHECK_MS = 10_000;

/**
 * The limit for these settings: never less than three leases with their pauses. The longest honest
 * step is the last job of a batch with both signing passes after it: the job budget (two site or
 * connector deadlines, 5 s and the settle time of an undo: within one lease), and passes that start no
 * job with less than half its lease left. With today's settings that is less than two minutes.
 */
export function stallLimitMs(s: {
  readonly leaseSeconds: number;
  readonly pollMs: number;
}): number {
  return Math.max(STALL_MS, 3 * (s.leaseSeconds * 1000 + s.pollMs));
}

/** One line for the log, then the end: exit code 1, so the platform sees a failure. */
export function endStalled(limitMs: number): void {
  console.error(`worker stopped: the loop has not moved for ${String(limitMs / 1000)} s`);
  process.exit(1);
}

export interface Watchdog {
  /** One step of the loop. The first one starts the watch: before it, start-up may wait for long. */
  readonly progress: () => void;
  /** Ends the watch; a later step does not start it again. */
  readonly stop: () => void;
}

/**
 * Calls `onStall` once when no `progress` came for `limitMs`. It counts its own looks and reads no
 * clock: a clock that steps, or a process that was frozen and goes on, is not a stall.
 */
export function watchdog(
  limitMs: number,
  onStall: (limitMs: number) => void = endStalled,
  checkMs = STALL_CHECK_MS,
): Watchdog {
  let looks = 0;
  let ended = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    ended = true;
    clearInterval(timer);
  };
  const look = () => {
    looks++;
    // The first look can come right after a step: only the time between looks is sure.
    if ((looks - 1) * checkMs < limitMs) return;
    stop();
    onStall(limitMs);
  };
  return {
    progress: () => {
      looks = 0;
      if (timer === undefined && !ended) timer = setInterval(look, checkMs);
    },
    stop,
  };
}
