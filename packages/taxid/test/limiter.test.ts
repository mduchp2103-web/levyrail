import { describe, expect, it } from "vitest";
import { ViesLimiter } from "../src/index.js";
import type { Clock } from "../src/index.js";
import { FakeClock, T0 } from "./helpers.js";

/** A clock whose sleepers wake only when the test moves time forward to their wake-up moment. */
class TimerClock implements Clock {
  private t = T0.getTime();
  private readonly timers: { at: number; wake: () => void }[] = [];
  now(): Date {
    return new Date(this.t);
  }
  sleep(ms: number): Promise<void> {
    return new Promise((wake) => this.timers.push({ at: this.t + ms, wake }));
  }
  async runAll(): Promise<void> {
    for (;;) {
      await new Promise((r) => setImmediate(r));
      this.timers.sort((a, b) => a.at - b.at);
      const next = this.timers.shift();
      if (next === undefined) return;
      this.t = Math.max(this.t, next.at);
      next.wake();
    }
  }
}

describe("ViesLimiter", () => {
  it("never runs more than maxConcurrent calls at once", async () => {
    const limiter = new ViesLimiter({ maxConcurrent: 2, minIntervalMs: 0 }, new FakeClock(T0));
    let running = 0;
    let peak = 0;
    const gates: (() => void)[] = [];
    const job = () =>
      limiter.run(async () => {
        running++;
        peak = Math.max(peak, running);
        await new Promise<void>((resolve) => gates.push(resolve));
        running--;
      });
    const all = Promise.all([job(), job(), job(), job(), job()]);
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setImmediate(r));
      gates.shift()?.();
    }
    await all;
    expect(peak).toBe(2);
  });

  it("starts calls at least minIntervalMs apart", async () => {
    const clock = new TimerClock();
    const limiter = new ViesLimiter({ maxConcurrent: 5, minIntervalMs: 500 }, clock);
    const starts: number[] = [];
    const all = Promise.all(
      [1, 2, 3, 4].map(() =>
        limiter.run(() => Promise.resolve(starts.push(clock.now().getTime()))),
      ),
    );
    await clock.runAll();
    await all;
    expect(starts).toHaveLength(4);
    starts.sort((a, b) => a - b);
    for (let i = 1; i < starts.length; i++) {
      expect((starts[i] ?? 0) - (starts[i - 1] ?? 0)).toBeGreaterThanOrEqual(500);
    }
    expect((starts[3] ?? 0) - (starts[0] ?? 0)).toBe(1500);
  });

  it("frees its slot when a call fails", async () => {
    const limiter = new ViesLimiter({ maxConcurrent: 1, minIntervalMs: 0 }, new FakeClock(T0));
    await expect(limiter.run(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    await expect(limiter.run(() => Promise.resolve(1))).resolves.toBe(1);
  });

  it("rejects a nonsensical configuration", () => {
    expect(
      () => new ViesLimiter({ maxConcurrent: 0, minIntervalMs: 0 }, new FakeClock(T0)),
    ).toThrow(RangeError);
    expect(
      () => new ViesLimiter({ maxConcurrent: 1, minIntervalMs: -1 }, new FakeClock(T0)),
    ).toThrow(RangeError);
  });
});
