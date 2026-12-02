/**
 * Slots of the ring: the current minute and the five before it. Six, so that the count always
 * covers at least the five minutes between two runs of the probe (infra/alerts/rules.json): with
 * five slots an error in the first seconds after a run would have left the window by the next.
 */
export const ERROR_SLOTS = 6;
/** The header of `GET /ready` that carries the count (issue #302; read by infra/alerts/probe.ts). */
export const ERRORS_HEADER = "Levyrail-Errors-5m";

/**
 * Unexpected server errors of this process in the last five minutes, for the alert "5xx"
 * (deploy-spec §6): Render has no metric on the HTTP error rate. What is counted is decided in
 * `createApp`: an answer of 500 or more that is not a 503, and a request that ran out of its time
 * budget. A 503 a route sends on purpose (sign-up switched off, kill switch busy, the role gate,
 * /ready itself) is not: anyone could raise the number with it. A ring of one number per minute:
 * no path, no tenant, no request is stored, and the memory is fixed. Per process: with one
 * instance (the beta) it is the service's count; with several, each instance has its own.
 */
export class ErrorCounter {
  private readonly buckets = new Array<number>(ERROR_SLOTS).fill(0);
  private readonly minutes = new Array<number>(ERROR_SLOTS).fill(-1);

  constructor(private readonly now: () => number = Date.now) {}

  private minute(): number {
    return Math.floor(this.now() / 60_000);
  }

  record(): void {
    const m = this.minute();
    const i = ((m % ERROR_SLOTS) + ERROR_SLOTS) % ERROR_SLOTS;
    if (this.minutes[i] !== m) {
      this.minutes[i] = m;
      this.buckets[i] = 0;
    }
    this.buckets[i] = (this.buckets[i] ?? 0) + 1;
  }

  /** The count over the current minute and the five before it. */
  count(): number {
    const m = this.minute();
    let total = 0;
    for (let i = 0; i < ERROR_SLOTS; i++) {
      const at = this.minutes[i] ?? -1;
      if (at <= m && at > m - ERROR_SLOTS) total += this.buckets[i] ?? 0;
    }
    return total;
  }
}
