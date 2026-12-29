/**
 * Slots of the ring: the current minute and the sixty before it. Sixty-one, so that the count
 * always covers at least the hour between a wrong code and the probe that reads it
 * (infra/alerts/rules.json): with sixty an answer in the first seconds after a run would have left
 * the window one run later.
 */
export const SIGNIN_CODE_SLOTS = 61;
/** The header of `GET /ready` that carries the count (ADR-005b §8, issue #2235; read by infra/alerts/probe.ts). */
export const SIGNIN_CODE_HEADER = "Levyrail-Signin-Code-Wrong-1h";

/**
 * Sign-in codes refused in the last hour by this process, for the alert "many wrong codes"
 * (ADR-005b §8, #2235): one wrong code is a typing mistake, a hundred in an hour is somebody
 * guessing across many addresses, the one attack the per-code and per-address limits do not show.
 * What is counted is decided where the route answers (`400 invalid_code`, every cause alike: the
 * route does not tell them apart and neither does this number). A ring of one number per minute:
 * no code, address, IP, tenant or request is stored, and the memory is fixed. Per process: with one
 * instance (the beta) it is the service's count; with several, each instance has its own.
 */
export class SignInCodeCounter {
  private readonly buckets = new Array<number>(SIGNIN_CODE_SLOTS).fill(0);
  private readonly minutes = new Array<number>(SIGNIN_CODE_SLOTS).fill(-1);

  constructor(private readonly now: () => number = Date.now) {}

  private minute(): number {
    return Math.floor(this.now() / 60_000);
  }

  record(): void {
    const m = this.minute();
    const i = ((m % SIGNIN_CODE_SLOTS) + SIGNIN_CODE_SLOTS) % SIGNIN_CODE_SLOTS;
    if (this.minutes[i] !== m) {
      this.minutes[i] = m;
      this.buckets[i] = 0;
    }
    this.buckets[i] = (this.buckets[i] ?? 0) + 1;
  }

  /** The count over the current minute and the sixty before it. */
  count(): number {
    const m = this.minute();
    let total = 0;
    for (let i = 0; i < SIGNIN_CODE_SLOTS; i++) {
      const at = this.minutes[i] ?? -1;
      if (at <= m && at > m - SIGNIN_CODE_SLOTS) total += this.buckets[i] ?? 0;
    }
    return total;
  }
}
