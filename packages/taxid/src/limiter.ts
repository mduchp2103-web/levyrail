import type { Clock } from "./clock.js";

export interface RateLimit {
  /** Calls running at the same time. */
  maxConcurrent: number;
  /** Minimum time between the start of two calls. */
  minIntervalMs: number;
}

/** Keeps calls to VIES under a configured pace; one limiter is shared by all callers. */
export class ViesLimiter {
  private active = 0;
  private lastStart: number | null = null;
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly limit: RateLimit,
    private readonly clock: Clock,
  ) {
    if (!Number.isInteger(limit.maxConcurrent) || limit.maxConcurrent < 1) {
      throw new RangeError("maxConcurrent must be an integer >= 1");
    }
    if (!Number.isFinite(limit.minIntervalMs) || limit.minIntervalMs < 0) {
      throw new RangeError("minIntervalMs must be >= 0");
    }
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    while (this.active >= this.limit.maxConcurrent) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    // Take the slot and the start time before any await so that concurrent callers queue behind us.
    this.active++;
    try {
      if (this.lastStart !== null) {
        const wait = this.lastStart + this.limit.minIntervalMs - this.clock.now().getTime();
        if (wait > 0) {
          this.lastStart += this.limit.minIntervalMs;
          await this.clock.sleep(wait);
        } else {
          this.lastStart = this.clock.now().getTime();
        }
      } else {
        this.lastStart = this.clock.now().getTime();
      }
      return await fn();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}
