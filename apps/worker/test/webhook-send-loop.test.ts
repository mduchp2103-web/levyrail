// ADR-028 §2.5 (worker wiring): the loop starts a pass of the webhook sender at start-up and then
// at most once per WEBHOOK_SEND_EVERY_MS, single flight, without waiting for it; a failing pass is
// logged by class and never stops the jobs; on stop a pass in flight gets a bounded wait. The
// database and the job runner are replaced; the loop under test is the real one.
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

const { runLoop, WEBHOOK_SEND_EVERY_MS } = await import("../src/loop.js");
type Deps = Parameters<typeof runLoop>[0];
type Report = {
  delivered: number;
  retry: number;
  failed: number;
  unknown: number;
  alreadyClosed: number;
  unrecorded: number;
};

const START = Date.parse("2027-03-04T10:00:00Z");
const none: Report = {
  delivered: 0,
  retry: 0,
  failed: 0,
  unknown: 0,
  alreadyClosed: 0,
  unrecorded: 0,
};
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
  stopWaitMs?: number,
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
      webhooks: {
        run: (given) => {
          expect(given).toBe(db);
          startedAt.push(t - START);
          return run(t - START);
        },
        ...(stopWaitMs === undefined ? {} : { stopWaitMs }),
      },
    },
    stop.signal,
    () => Promise.resolve(),
  );
  return { out, startedAt };
};

it("sends at start-up, not again within the interval, again once it has passed; counts are logged only when something was handled", async () => {
  const E = WEBHOOK_SEND_EVERY_MS;
  const { startedAt } = await drive([E - 1, 1, 10, E - 10, 0], (at) =>
    Promise.resolve(
      at === E
        ? { delivered: 2, retry: 1, failed: 3, unknown: 1, alreadyClosed: 1, unrecorded: 1 }
        : none,
    ),
  );
  expect(startedAt).toEqual([0, E, 2 * E]);
  expect(lines).toEqual([
    "worker webhook send: delivered=2 retry=1 failed=3 unknown=1 already_closed=1 unrecorded=1",
  ]);
  expect(errors).toEqual([]);
});

it("a failing pass is logged by class only, and the jobs of both tenants still run", async () => {
  const E = WEBHOOK_SEND_EVERY_MS;
  runJob.mockResolvedValue(undefined);
  const failure = new Error("Failed query: https://hooks.example/h?token=SECRET", {
    cause: Object.assign(new Error("SECRET"), { code: "57P01" }),
  });
  const { out, startedAt } = await drive(
    [0, E, 0],
    (at) => (at === 0 ? Promise.reject(failure) : Promise.resolve(none)),
    [[job("j1", "org-a"), job("j2", "org-b")], [job("j3", "org-b")]],
  );
  expect(startedAt).toEqual([0, E]);
  expect(out.jobs).toBe(3);
  expect(errors).toHaveLength(1);
  expect(errors[0]?.split("\n")[0]).toBe("worker webhook send failed: Error 57P01");
  expect(errors.join("\n")).not.toContain("SECRET");
  expect(lines).toEqual([]);
});

it("a pass that never returns does not delay a claim, starts no second pass, and the stop waits for it only the bounded time", async () => {
  const E = WEBHOOK_SEND_EVERY_MS;
  runJob.mockResolvedValue(undefined);
  const began = Date.now();
  const { out, startedAt } = await drive(
    [E, E, E],
    () => new Promise<Report>(() => undefined),
    [[job("j1", "org-a")], [job("j2", "org-b")], []],
    40,
  );
  expect(startedAt).toEqual([0]);
  expect(out.jobs).toBe(2);
  const took = Date.now() - began;
  expect(took).toBeGreaterThanOrEqual(35);
  expect(took).toBeLessThan(2_000);
});

it("on stop, a pass in flight is awaited so its verdicts are written before the pool closes", async () => {
  let finished = false;
  const { startedAt } = await drive(
    [0],
    () =>
      new Promise<Report>((resolve) =>
        setTimeout(() => {
          finished = true;
          resolve({ ...none, unknown: 1 });
        }, 30),
      ),
    [],
    5_000,
  );
  expect(startedAt).toEqual([0]);
  expect(finished).toBe(true);
  expect(lines).toEqual([
    "worker webhook send: delivered=0 retry=0 failed=0 unknown=1 already_closed=0 unrecorded=0",
  ]);
});

it("a pass can ask whether the worker was told to stop", async () => {
  claimJobs.mockResolvedValue([]);
  const stop = new AbortController();
  const said: unknown[] = [];
  await runLoop(
    { db: {}, now: () => new Date(START) } as unknown as Deps,
    {
      leaseSeconds: 60,
      pollMs: 1,
      batch: 2,
      webhooks: {
        run: (_db, stopped) => {
          said.push(stopped?.());
          stop.abort();
          said.push(stopped?.());
          return Promise.resolve(none);
        },
      },
    },
    stop.signal,
  );
  expect(said).toEqual([false, true]);
});
