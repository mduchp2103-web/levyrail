// ADR-028 §2.2 (amended 18/12), worker wiring: the loop starts the pass that writes the kill switch
// events before a claim, at most once per pollMs, single flight, without waiting for it; a failing
// pass is logged by class and never stops the jobs of any tenant. The database and the job runner
// are replaced; the loop under test is the real one.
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
type Report = { calls: number };

const START = Date.parse("2027-03-04T10:00:00Z");
const POLL = 1000;
const quiet: Report = { calls: 0 };
const job = (id: string, org: string) => ({
  jobId: id,
  claimToken: `t-${id}`,
  orgId: org,
  kind: "dispatch",
  actionId: `a-${id}`,
});

let errors: string[];
let lines: string[];
beforeEach(() => {
  errors = [];
  lines = [];
  claimJobs.mockReset();
  runJob.mockReset();
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    errors.push(a.map(String).join(" "));
  });
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    lines.push(a.map(String).join(" "));
  });
});
afterEach(() => vi.restoreAllMocks());

/** One claim per step, the clock moved by the step during the claim. */
const drive = async (
  steps: readonly number[],
  run: (at: number) => Promise<Report>,
  batches: readonly unknown[][] = [],
  opts: { jobMs?: number; stopWaitMs?: number } = {},
) => {
  let t = START;
  let poll = 0;
  const startedAt: number[] = [];
  const stop = new AbortController();
  claimJobs.mockImplementation(async () => {
    const batch = batches[poll] ?? [];
    t += steps[poll] ?? 0;
    if (++poll >= steps.length) stop.abort();
    await new Promise((r) => setTimeout(r, 0));
    return batch;
  });
  // A job takes `jobMs` of the (fake) clock.
  runJob.mockImplementation(() => {
    t += opts.jobMs ?? 0;
    return Promise.resolve("ok");
  });
  const db = { marker: "db" };
  const out = await runLoop(
    { db, now: () => new Date(t) } as unknown as Deps,
    {
      leaseSeconds: 60,
      pollMs: POLL,
      batch: 10,
      killSwitchEvents: {
        stopWaitMs: opts.stopWaitMs ?? 0,
        run: (given) => {
          expect(given).toBe(db);
          startedAt.push(t - START);
          return run(t - START);
        },
      },
    },
    stop.signal,
    () => Promise.resolve(),
  );
  return { out, startedAt };
};

it("starts at start-up, not again within the poll interval, again once it has passed; a line only when a call worked", async () => {
  const { startedAt } = await drive([POLL - 1, 1, 10, POLL - 10, 0], (at) =>
    Promise.resolve(at === POLL ? { calls: 2 } : quiet),
  );
  expect(startedAt).toEqual([0, POLL, 2 * POLL]);
  expect(lines).toEqual(["worker kill switch events: calls=2"]);
  expect(errors).toEqual([]);
});

it("a failing pass is logged by class only, and the jobs of both tenants still run", async () => {
  runJob.mockResolvedValue(undefined);
  const failure = new Error("Failed query: select store_kill_switch_events('SECRET-ORG')", {
    cause: Object.assign(new Error("SECRET"), { code: "57P01" }),
  });
  const { out, startedAt } = await drive(
    [0, POLL, 0],
    (at) => (at === 0 ? Promise.reject(failure) : Promise.resolve(quiet)),
    [[job("j1", "org-a"), job("j2", "org-b")], [job("j3", "org-b")]],
  );
  expect(startedAt).toEqual([0, POLL]);
  expect(out.jobs).toBe(3);
  expect(errors).toHaveLength(1);
  expect(errors[0]?.split("\n")[0]).toBe("worker kill switch events failed: Error 57P01");
  expect(errors.join("\n")).not.toContain("SECRET");
});

it("a pass that never returns delays no claim and starts no second pass", async () => {
  runJob.mockResolvedValue(undefined);
  const { out, startedAt } = await drive(
    [POLL, POLL, POLL],
    () => new Promise<Report>(() => undefined),
    [[job("j1", "org-a")], [job("j2", "org-b")], []],
  );
  expect(startedAt).toEqual([0]);
  expect(out.jobs).toBe(2);
});

it("a slow batch does not push the start past one poll interval: the pass starts between the jobs", async () => {
  // Two jobs of 2.5 polls each in one claimed batch; the pass ran at 0 and finished at once.
  const { out, startedAt } = await drive(
    [0, 0],
    () => Promise.resolve(quiet),
    [[job("j1", "org-a"), job("j2", "org-b")], []],
    { jobMs: POLL * 2.5 },
  );
  expect(out.jobs).toBe(2);
  // At the top (0), before the first job (0: within the interval, no start), before the second
  // job (2.5 polls later: a start). Never stuck at [0] until the batch ends.
  expect(startedAt).toEqual([0, POLL * 2.5, POLL * 5]);
});

it("a clock that stepped backwards starts the pass at once", async () => {
  const { startedAt } = await drive([0, -5 * POLL, 0], () => Promise.resolve(quiet));
  expect(startedAt).toEqual([0, -5 * POLL]);
});

it("on stop, a pass in flight is awaited up to stopWaitMs and no longer; the loop is told it was stopped", async () => {
  let finished = false;
  let wasStopped = false;
  const stop = new AbortController();
  claimJobs.mockImplementation(() => {
    stop.abort();
    return Promise.resolve([]);
  });
  const t0 = Date.now();
  await runLoop(
    { db: {}, now: () => new Date(START) } as unknown as Deps,
    {
      leaseSeconds: 60,
      pollMs: POLL,
      batch: 10,
      killSwitchEvents: {
        stopWaitMs: 500,
        run: async (_db, stopped) => {
          await new Promise((r) => setTimeout(r, 30));
          wasStopped = stopped();
          finished = true;
          return quiet;
        },
      },
    },
    stop.signal,
    () => Promise.resolve(),
  );
  expect(finished).toBe(true);
  expect(wasStopped).toBe(true);
  // A pass that never returns is left after stopWaitMs (50 ms here), not waited for ever.
  const stop2 = new AbortController();
  claimJobs.mockImplementation(() => {
    stop2.abort();
    return Promise.resolve([]);
  });
  const t1 = Date.now();
  await runLoop(
    { db: {}, now: () => new Date(START) } as unknown as Deps,
    {
      leaseSeconds: 60,
      pollMs: POLL,
      batch: 10,
      killSwitchEvents: { stopWaitMs: 50, run: () => new Promise<Report>(() => undefined) },
    },
    stop2.signal,
    () => Promise.resolve(),
  );
  expect(Date.now() - t1).toBeLessThan(1000);
  expect(t1 - t0).toBeGreaterThanOrEqual(0);
});
