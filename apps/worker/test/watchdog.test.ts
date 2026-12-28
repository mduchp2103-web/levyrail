// F14-27: a loop that no longer moves ends the process. Here the watchdog itself, on fake timers, and
// `main()` that hands the loop its `progress`; watchdog.pg.test.ts runs it on a connection gone silent.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../src/role-guard.js", async (actual) => ({
  ...(await actual<Record<string, unknown>>()),
  awaitRuntimeLogin: () => Promise.resolve(true),
  awaitWorkerRole: () => Promise.resolve(true),
}));
const runLoop = vi.fn();
vi.mock("../src/loop.js", async (actual) => ({
  ...(await actual<Record<string, unknown>>()),
  runLoop,
}));
const { main } = await import("../src/main.js");
const { STALL_CHECK_MS, STALL_MS, stallLimitMs, watchdog } = await import("../src/watchdog.js");

let exit: ReturnType<typeof vi.spyOn>;
let err: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.useFakeTimers();
  exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  err = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  runLoop.mockReset();
});

it("ends the process once, one look after the limit and never before it, with one line", async () => {
  watchdog(STALL_MS).progress();
  await vi.advanceTimersByTimeAsync(STALL_MS);
  expect(exit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(STALL_CHECK_MS);
  expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  expect(err).toHaveBeenCalledExactlyOnceWith("worker stopped: the loop has not moved for 300 s");
  await vi.advanceTimersByTimeAsync(3 * STALL_MS);
  expect(exit).toHaveBeenCalledTimes(1);
});

it("counts from the first step, and each step starts the count again", async () => {
  const dog = watchdog(STALL_MS);
  await vi.advanceTimersByTimeAsync(3 * STALL_MS); // start-up waits for the database
  for (let i = 0; i < 5; i++) {
    dog.progress();
    await vi.advanceTimersByTimeAsync(STALL_MS);
  }
  expect(exit).not.toHaveBeenCalled();
});

it("the end of the loop ends the watch, for good", async () => {
  const dog = watchdog(STALL_MS);
  dog.progress();
  dog.stop();
  dog.progress();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(3 * STALL_MS);
  expect(exit).not.toHaveBeenCalled();
});

it("a clock that steps by a day is not a stall: only the watchdog's own looks count", async () => {
  watchdog(STALL_MS).progress();
  await vi.advanceTimersByTimeAsync(20_000);
  vi.setSystemTime(Date.now() + 86_400_000);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(exit).not.toHaveBeenCalled();
});

it("the limit is five minutes, and longer for a longer lease or pause", () => {
  expect(stallLimitMs({ leaseSeconds: 60, pollMs: 1_000 })).toBe(300_000);
  expect(stallLimitMs({ leaseSeconds: 600, pollMs: 1_000 })).toBe(1_803_000);
  expect(stallLimitMs({ leaseSeconds: 60, pollMs: 600_000 })).toBe(1_980_000);
});

const env = {
  NODE_ENV: "development",
  LEVYRAIL_ENV: "development",
  // Never connected to: the role checks and the loop are replaced.
  DATABASE_URL: "postgres://u:p@127.0.0.1:1/db",
};

it("main() ends the process when its loop has not moved for the limit", async () => {
  runLoop.mockImplementation((_deps, settings: { progress: () => void }) => {
    settings.progress();
    return new Promise(() => undefined);
  });
  void main(env);
  await vi.advanceTimersByTimeAsync(STALL_MS);
  expect(runLoop).toHaveBeenCalledTimes(1);
  expect(exit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2 * STALL_CHECK_MS);
  expect(exit).toHaveBeenCalledExactlyOnceWith(1);
});

it("main() leaves no watch behind when its loop has ended", async () => {
  runLoop.mockImplementation((_deps, settings: { progress: () => void }) => {
    settings.progress();
    return Promise.resolve({ jobs: 0 });
  });
  await main(env);
  expect(vi.getTimerCount()).toBe(0);
});
