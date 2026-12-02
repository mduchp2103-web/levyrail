/** The window the count covers: the probe runs every 5 minutes (infra/alerts/rules.json). */
export const ERROR_WINDOW_MINUTES = 5;
/** The header of `GET /ready` that carries the count (issue #302; read by infra/alerts/probe.ts). */
export const ERRORS_HEADER = "Levyrail-Errors-5m";

/**
 * Server errors (status >= 500) answered by this process in the last five minutes, for the alert
 * "5xx" (deploy-spec §6): Render has no metric on the HTTP error rate. A ring of one number per
 * minute: no path, no tenant, no request is stored, and the memory is fixed. Per process: with
 * one instance (the beta) it is the service's count; with several, each instance has its own.
 */
export class ErrorCounter {
  private readonly buckets = new Array<number>(ERROR_WINDOW_MINUTES).fill(0);
  private readonly minutes = new Array<number>(ERROR_WINDOW_MINUTES).fill(-1);

  constructor(private readonly now: () => number = Date.now) {}

  private minute(): number {
    return Math.floor(this.now() / 60_000);
  }

  record(): void {
    const m = this.minute();
    const i = ((m % ERROR_WINDOW_MINUTES) + ERROR_WINDOW_MINUTES) % ERROR_WINDOW_MINUTES;
    if (this.minutes[i] !== m) {
      this.minutes[i] = m;
      this.buckets[i] = 0;
    }
    this.buckets[i] = (this.buckets[i] ?? 0) + 1;
  }

  /** The count over the current minute and the four before it. */
  count(): number {
    const m = this.minute();
    let total = 0;
    for (let i = 0; i < ERROR_WINDOW_MINUTES; i++) {
      const at = this.minutes[i] ?? -1;
      if (at <= m && at > m - ERROR_WINDOW_MINUTES) total += this.buckets[i] ?? 0;
    }
    return total;
  }
}
