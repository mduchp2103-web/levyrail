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
  const db = { marker: "db" };
  const out = await runLoop(
    { db, now: () => new Date(t) } as unknown as Deps,
    {
      leaseSeconds: 60,
      pollMs: POLL,
      batch: 10,
      killSwitchEvents: {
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
