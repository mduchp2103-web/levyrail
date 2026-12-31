// ADR-032 §3.4, worker wiring: the loop starts the verify-only pass before a claim and between the
// jobs of a claimed batch, at most once per pollMs, single flight, without waiting for it; a
// failing pass is logged by class and never stops the jobs of any tenant; on stop a pass in flight
// is awaited for a bounded time. The database and the job runner are replaced; the loop under test
// is the real one.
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

const START = Date.parse("2027-03-04T10:00:00Z");
const POLL = 1000;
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
  run: (at: number) => Promise<number>,
  batches: readonly unknown[][] = [],
  opts: { jobMs?: number } = {},
) => {
  let t = START;
  let poll = 0;
  const startedAt: number[] = [];
  const ran: string[] = [];
  const stop = new AbortController();
  claimJobs.mockImplementation(async () => {
    const batch = batches[poll] ?? [];
    t += steps[poll] ?? 0;
    if (++poll >= steps.length) stop.abort();
    await new Promise((r) => setTimeout(r, 0));
    return batch;
  });
  // A job takes `jobMs` of the (fake) clock.
  runJob.mockImplementation((_deps: unknown, j: { orgId: string; jobId: string }) => {
    t += opts.jobMs ?? 0;
    ran.push(`${j.orgId}/${j.jobId}`);
    return Promise.resolve("ok");
  });
  const db = { marker: "db" };
  const out = await runLoop(
    { db, now: () => new Date(t) } as unknown as Deps,
    {
      leaseSeconds: 60,
      pollMs: POLL,
      batch: 10,
      verify: {
        stopWaitMs: 0,
        run: (given, stopped) => {
          expect(given).toBe(db);
          expect(typeof stopped).toBe("function");
          startedAt.push(t - START);
          return run(t - START);
        },
      },
    },
    stop.signal,
    () => Promise.resolve(),
  );
  return { out, startedAt, ran };
};

it("starts at start-up, not again within the poll interval, again once it has passed; a line only when jobs > 0", async () => {
  const { startedAt } = await drive([POLL - 1, 1, 10, POLL - 10, 0], (at) =>
    Promise.resolve(at === POLL ? 3 : 0),
  );
  expect(startedAt).toEqual([0, POLL, 2 * POLL]);
  expect(lines).toEqual(["worker verify-only: jobs=3"]);
  expect(errors).toEqual([]);
});

it("a failing pass is logged by class only, and the jobs of both tenants still run", async () => {
  const failure = new Error("Failed query: select claim_verification_job -- SECRET-ORG token", {
    cause: Object.assign(new Error("SECRET"), { code: "57P01" }),
  });
  const { out, startedAt, ran } = await drive(
    [0, POLL, 0],
    (at) => (at === 0 ? Promise.reject(failure) : Promise.resolve(0)),
    [[job("j1", "org-a"), job("j2", "org-b")], [job("j3", "org-b")]],
  );
  expect(startedAt).toEqual([0, POLL]);
  expect(out.jobs).toBe(3);
  expect(ran).toEqual(["org-a/j1", "org-b/j2", "org-b/j3"]);
  expect(errors).toHaveLength(1);
  expect(errors[0]?.split("\n")[0]).toBe("worker verify-only failed: Error 57P01");
  expect(errors.join("\n")).not.toContain("SECRET");
  expect(lines).toEqual([]);
});

it("a pass that never returns delays no claim and starts no second pass", async () => {
  const { out, startedAt, ran } = await drive(
    [POLL, POLL, POLL],
    () => new Promise<number>(() => undefined),
    [[job("j1", "org-a")], [job("j2", "org-b")], []],
  );
  expect(startedAt).toEqual([0]);
  expect(claimJobs).toHaveBeenCalledTimes(3);
  expect(out.jobs).toBe(2);
  expect(ran).toEqual(["org-a/j1", "org-b/j2"]);
});

it("a slow batch does not push the start past one poll interval: the pass starts between the jobs", async () => {
  // Two jobs of 2.5 polls each in one claimed batch; the pass ran at 0 and finished at once.
  const { out, startedAt } = await drive(
    [0, 0],
    () => Promise.resolve(0),
    [[job("j1", "org-a"), job("j2", "org-b")], []],
    { jobMs: POLL * 2.5 },
  );
  expect(out.jobs).toBe(2);
  // At the top (0), before the first job (0: within the interval, no start), before the second
  // job (2.5 polls later: a start). Never stuck at [0] until the batch ends.
  expect(startedAt).toEqual([0, POLL * 2.5, POLL * 5]);
});

it("on stop, a pass in flight is awaited up to stopWaitMs and no longer; the pass sees stopped()", async () => {
  let finished = false;
  let wasStopped = false;
  const stop = new AbortController();
  claimJobs.mockImplementation(() => {
    stop.abort();
    return Promise.resolve([]);
  });
  await runLoop(
    { db: {}, now: () => new Date(START) } as unknown as Deps,
    {
      leaseSeconds: 60,
      pollMs: POLL,
      batch: 10,
      verify: {
        stopWaitMs: 500,
        run: async (_db, stopped) => {
          expect(stopped()).toBe(false);
          await new Promise((r) => setTimeout(r, 30));
          wasStopped = stopped();
          finished = true;
          return 0;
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
      verify: { stopWaitMs: 50, run: () => new Promise<number>(() => undefined) },
    },
    stop2.signal,
    () => Promise.resolve(),
  );
  const took = Date.now() - t1;
  expect(took).toBeGreaterThanOrEqual(45);
  expect(took).toBeLessThan(1000);
  expect(errors).toEqual([]);
});
