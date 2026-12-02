// Issue #237: a database error around the claim or inside a job must not end the worker, and must
// never make it run a job a second time by itself (hard rule 5). The database and the job runner
// are replaced here; the loop under test is the real one.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const claimJobs = vi.fn();
const runJob = vi.fn();
vi.mock("@levyrail/db", () => ({ claimJobs, workerHeartbeat: vi.fn() }));
vi.mock("../src/run.js", () => ({
  assertJobBudget: () => undefined,
  enoughLeaseLeft: () => true,
  kindsFor: () => ["dispatch"],
  runJob,
}));

const { runLoop } = await import("../src/loop.js");
type Deps = Parameters<typeof runLoop>[0];

const deps = { db: {}, now: () => new Date("2027-03-04T10:00:00Z") } as unknown as Deps;
const settings = { leaseSeconds: 60, pollMs: 10, batch: 10 };
// Two tenants, two sites: the loop treats their jobs alike.
const job = (id: string, org: string) => ({
  jobId: id,
  claimToken: `t-${id}`,
  orgId: org,
  kind: "dispatch",
  actionId: `a-${id}`,
});
/** As drizzle hands a driver error on: a wrapper without a code, the SQLSTATE on its cause. */
const pgError = (code: string) =>
  new Error("Failed query: secret postgres://u:p@h/db", {
    cause: Object.assign(new Error("secret"), { code }),
  });

let printed: string[];
/** The printed lines without their stack frames. */
const heads = () => printed.map((p) => p.split("\n")[0]);
beforeEach(() => {
  printed = [];
  claimJobs.mockReset();
  runJob.mockReset();
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    printed.push(a.map(String).join(" "));
  });
});
afterEach(() => vi.restoreAllMocks());

/** Runs the loop until `claimJobs` has nothing more to say, then stops it. */
const run = async () => {
  const stop = new AbortController();
  const waits: number[] = [];
  claimJobs.mockImplementation(() => {
    stop.abort();
    return Promise.resolve([]);
  });
  const out = await runLoop(deps, settings, stop.signal, (ms) => {
    waits.push(ms);
    return Promise.resolve();
  });
  return { out, waits };
};

it("a failed claim is said by class and SQLSTATE only, waited out for one poll, and asked again", async () => {
  claimJobs
    .mockRejectedValueOnce(pgError("57P01"))
    .mockRejectedValueOnce(new TypeError("secret text of a tenant"))
    .mockResolvedValueOnce([job("1", "org-a"), job("2", "org-b")]);
  runJob.mockResolvedValue("done");
  const { out, waits } = await run();
  expect(out).toEqual({ jobs: 2 });
  expect(claimJobs).toHaveBeenCalledTimes(4);
  expect(heads()).toEqual(["worker claim failed: Error 57P01", "worker claim failed: TypeError"]);
  // Below the first line: stack frames only, so a programming error can be found.
  for (const p of printed)
    for (const line of p.split("\n").slice(1)) expect(line).toMatch(/^\s+at /);
  expect(printed[1]?.split("\n").length).toBeGreaterThan(1);
  // One poll after each failed claim, and one after the empty claim that ends the run.
  expect(waits).toEqual([10, 10, 10]);
  expect(printed.join("\n")).not.toMatch(/secret|postgres:/);
});

it("a job that throws is not run again by the loop, is not counted, and does not starve the jobs after it", async () => {
  claimJobs
    .mockResolvedValueOnce([job("1", "org-a"), job("2", "org-b"), job("3", "org-a")])
    .mockResolvedValueOnce([job("4", "org-b")]);
  runJob
    .mockResolvedValueOnce("done") // job 1
    .mockRejectedValueOnce(pgError("08006")) // job 2: connection lost part-way
    .mockResolvedValue("done"); // jobs 3 and 4
  const { out } = await run();
  // Job 2 once only; job 3 of the same batch still runs.
  expect(runJob.mock.calls.map((c) => (c[1] as { jobId: string }).jobId)).toEqual([
    "1",
    "2",
    "3",
    "4",
  ]);
  expect(out).toEqual({ jobs: 3 }); // the failed one is not counted
  expect(heads()).toEqual(["worker job failed (dispatch): Error 08006"]);
  expect(printed.join("\n")).not.toMatch(/secret|postgres:/);
});

it("a code that is not a SQLSTATE is not printed; a thrown non-error prints 'error'", async () => {
  claimJobs
    .mockRejectedValueOnce(Object.assign(new Error("x"), { code: "ECONNREFUSED 10.0.0.1" }))
    .mockRejectedValueOnce("a string with a secret");
  await run();
  expect(heads()).toEqual(["worker claim failed: Error", "worker claim failed: error"]);
});

it("a stop signal during the wait after a failed claim ends the loop without another claim", async () => {
  const stop = new AbortController();
  claimJobs.mockRejectedValue(pgError("57P03"));
  const out = await runLoop(deps, settings, stop.signal, () => {
    stop.abort();
    return Promise.resolve();
  });
  expect(out).toEqual({ jobs: 0 });
  expect(claimJobs).toHaveBeenCalledTimes(1);
});
