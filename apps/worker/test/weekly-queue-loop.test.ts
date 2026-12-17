// ADR-027 §2.3 (worker wiring): the loop starts a queueing pass of the weekly report at start-up
// and then at most once per WEEKLY_QUEUE_EVERY_MS, single flight, without waiting for it; a failing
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

const { runLoop, WEEKLY_QUEUE_EVERY_MS } = await import("../src/loop.js");
type Deps = Parameters<typeof runLoop>[0];
type Report = { orgs: number; queued: number; failedOrgs: number };

const START = Date.parse("2027-03-04T10:00:00Z");
const quiet: Report = { orgs: 2, queued: 0, failedOrgs: 0 };
// Two tenants: the loop treats their jobs alike.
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
) => {
  let t = START;
  let poll = 0;
  const startedAt: number[] = [];
  const stop = new AbortController();
  claimJobs.mockImplementation(async () => {
    const batch = batches[poll] ?? [];
    t += steps[poll] ?? 0;
    if (++poll >= steps.length) stop.abort();
    // A macrotask, so a pass that resolved settles before the next poll reads the flag.
    await new Promise((r) => setTimeout(r, 0));
    return batch;
  });
  const db = { marker: "db" };
  const out = await runLoop(
    { db, now: () => new Date(t) } as unknown as Deps,
    {
      leaseSeconds: 60,
      pollMs: 10,
      batch: 10,
      weekly: {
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

it("queues at start-up, not again within the interval, again once it has passed; counts are logged only when something was queued", async () => {
  const E = WEEKLY_QUEUE_EVERY_MS;
  const { startedAt } = await drive([E - 1, 1, 10, E - 10, 0], (at) =>
    Promise.resolve(at === E ? { orgs: 2, queued: 3, failedOrgs: 1 } : quiet),
  );
  expect(startedAt).toEqual([0, E, 2 * E]);
  expect(lines).toEqual(["worker weekly report queue: orgs=2 queued=3 failed_orgs=1"]);
  expect(errors).toEqual([]);
});

it("a failing pass is logged by class only, and the jobs of both tenants still run", async () => {
  const E = WEEKLY_QUEUE_EVERY_MS;
  runJob.mockResolvedValue(undefined);
  const failure = new Error("Failed query: select queue_weekly_report('SECRET-ORG')", {
    cause: Object.assign(new Error("SECRET"), { code: "57P01" }),
  });
  const { out, startedAt } = await drive(
    [0, E, 0],
    (at) => (at === 0 ? Promise.reject(failure) : Promise.resolve(quiet)),
    [[job("j1", "org-a"), job("j2", "org-b")], [job("j3", "org-b")]],
  );
  expect(startedAt).toEqual([0, E]);
  expect(out.jobs).toBe(3);
  expect(errors).toHaveLength(1);
  expect(errors[0]?.split("\n")[0]).toBe("worker weekly queue failed: Error 57P01");
  expect(errors.join("\n")).not.toContain("SECRET");
});

it("a pass that never returns delays no claim and starts no second pass", async () => {
  const E = WEEKLY_QUEUE_EVERY_MS;
  runJob.mockResolvedValue(undefined);
  const { out, startedAt } = await drive([E, E, E], () => new Promise<Report>(() => undefined), [
    [job("j1", "org-a")],
    [job("j2", "org-b")],
    [],
  ]);
  expect(startedAt).toEqual([0]);
  expect(out.jobs).toBe(2);
});
