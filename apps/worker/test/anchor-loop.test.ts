// ADR-023 §5.3 (worker wiring): the loop starts an anchor pass at start-up and then at most once
// per `everyMs`, single flight, without waiting for it; a failing pass is said by class and never
// stops the jobs; on stop the pass is told so, and a pass in flight gets a bounded wait that runs
// at the same time as the chat sender's. The database and the job runner are replaced; the loop
// under test is the real one.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const claimJobs = vi.fn();
const runJob = vi.fn();
vi.mock("@levyrail/db", () => ({
  claimJobs,
  workerHeartbeat: vi.fn(),
  authHousekeeping: vi.fn(),
}));
vi.mock("../src/run.js", () => ({
  assertJobBudget: () => undefined,
  enoughLeaseLeft: () => true,
  kindsFor: () => ["dispatch"],
  runJob,
}));

const { runLoop } = await import("../src/loop.js");
type Deps = Parameters<typeof runLoop>[0];
type Settings = Parameters<typeof runLoop>[1];

const START = Date.parse("2027-03-04T10:00:00Z");
const EVERY = 30_000;
const job = (id: string, org: string) => ({
  jobId: id,
  claimToken: `t-${id}`,
  orgId: org,
  kind: "dispatch",
  actionId: `a-${id}`,
});

let errors: string[];
beforeEach(() => {
  errors = [];
  claimJobs.mockReset();
  runJob.mockReset();
  runJob.mockResolvedValue(undefined);
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    errors.push(a.map(String).join(" "));
  });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

/** One claim per step, the clock moved by the step during the claim. */
const drive = async (
  steps: readonly number[],
  run: (at: number, stopped: () => boolean) => Promise<number>,
  batches: readonly unknown[][] = [],
  extra: Partial<Settings> & { stopWaitMs?: number } = {},
) => {
  let t = START;
  let poll = 0;
  const startedAt: number[] = [];
  const stop = new AbortController();
  claimJobs.mockImplementation(async () => {
    const batch = batches[poll] ?? [];
    t += steps[poll] ?? 0;
    if (++poll >= steps.length) stop.abort();
    // a macrotask, so a pass that resolved settles before the next poll reads the flag
    await new Promise((r) => setTimeout(r, 0));
    return batch;
  });
  const db = { marker: "db" };
  const { stopWaitMs, ...rest } = extra;
  const out = await runLoop(
    { db, now: () => new Date(t) } as unknown as Deps,
    {
      leaseSeconds: 60,
      pollMs: 10,
      batch: 10,
      ...rest,
      anchor: {
        run: (given, stopped) => {
          expect(given).toBe(db);
          startedAt.push(t - START);
          return run(t - START, stopped);
        },
        everyMs: EVERY,
        ...(stopWaitMs === undefined ? {} : { stopWaitMs }),
      },
    },
    stop.signal,
    () => Promise.resolve(),
  );
  return { out, startedAt };
};

it("runs at start-up, not again within the interval, again once it has passed", async () => {
  const { startedAt } = await drive([EVERY - 1, 1, 10, EVERY - 10, 0], () => Promise.resolve(0));
  expect(startedAt).toEqual([0, EVERY, 2 * EVERY]);
  expect(errors).toEqual([]);
});

it("a failing pass is said by class only, and the jobs of both tenants still run", async () => {
  const failure = new Error("connect https://rpc.test/SECRET", {
    cause: Object.assign(new Error("SECRET"), { code: "57P01" }),
  });
  const { out, startedAt } = await drive(
    [0, EVERY, 0],
    (at) => (at === 0 ? Promise.reject(failure) : Promise.resolve(0)),
    [[job("j1", "org-a"), job("j2", "org-b")], [job("j3", "org-b")]],
  );
  expect(startedAt).toEqual([0, EVERY]);
  expect(out.jobs).toBe(3);
  expect(errors).toHaveLength(1);
  expect(errors[0]?.split("\n")[0]).toBe("worker anchor failed: Error 57P01");
  expect(errors.join("\n")).not.toContain("SECRET");
});

it("a pass that never returns delays no claim, starts no second pass, and the stop waits for it only the bounded time", async () => {
  const began = Date.now();
  const { out, startedAt } = await drive(
    [EVERY, EVERY, EVERY],
    () => new Promise<number>(() => undefined),
    [[job("j1", "org-a")], [job("j2", "org-b")], []],
    { stopWaitMs: 40 },
  );
  expect(startedAt).toEqual([0]);
  expect(out.jobs).toBe(2);
  const took = Date.now() - began;
  expect(took).toBeGreaterThanOrEqual(35);
  expect(took).toBeLessThan(2_000);
});

it("on stop the pass is told so, and a pass in flight is awaited before the pool closes", async () => {
  let finished = false;
  let sawStop = false;
  await drive(
    [0],
    (_at, stopped) =>
      new Promise<number>((resolve) =>
        setTimeout(() => {
          sawStop = stopped();
          finished = true;
          resolve(1);
        }, 30),
      ),
    [],
    { stopWaitMs: 5_000 },
  );
  expect(sawStop).toBe(true);
  expect(finished).toBe(true);
});

it("the anchor and chat waits on stop run at the same time, each with its own bound", async () => {
  const began = Date.now();
  await drive([0], () => new Promise<number>(() => undefined), [], {
    stopWaitMs: 300,
    chat: { run: () => new Promise(() => undefined), stopWaitMs: 300 },
  });
  const took = Date.now() - began;
  expect(took).toBeGreaterThanOrEqual(290);
  expect(took).toBeLessThan(550);
});
