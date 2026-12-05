// LEV-019 spec §6: the loop evaluates the anomaly rules at start-up and then at most once per
// minute, single flight; a failure is logged by class and never stops or delays the jobs. The
// database and the job runner are replaced; the loop under test is the real one.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const claimJobs = vi.fn();
const runJob = vi.fn();
vi.mock("@levyrail/db", () => ({
  claimJobs,
  workerHeartbeat: vi.fn(),
  authHousekeeping: vi.fn(),
  scanAnomalies: vi.fn(),
}));
vi.mock("../src/run.js", () => ({
  assertJobBudget: () => undefined,
  enoughLeaseLeft: () => true,
  kindsFor: () => ["dispatch"],
  runJob,
}));

const { runLoop, ANOMALY_SCAN_EVERY_MS, ANOMALY_SCAN_STATEMENT_MS } =
  await import("../src/loop.js");
type Deps = Parameters<typeof runLoop>[0];
interface Scan {
  alerts: number;
  failedOrgs: string[];
}

const START = Date.parse("2027-03-04T10:00:00Z");
const quiet: Scan = { alerts: 0, failedOrgs: [] };
// Two tenants, two sites: the loop treats their jobs alike.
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

/** One claim per clock step; returns the clock readings at which a scan was started. */
const drive = async (
  steps: readonly number[],
  run: (at: number) => Promise<Scan>,
  batches: readonly unknown[][] = [],
) => {
  let t = START;
  let poll = 0;
  const scannedAt: number[] = [];
  const stop = new AbortController();
  claimJobs.mockImplementation(() => {
    const batch = batches[poll] ?? [];
    t += steps[poll] ?? 0;
    if (++poll >= steps.length) stop.abort();
    return Promise.resolve(batch);
  });
  const out = await runLoop(
    { db: {}, now: () => new Date(t) } as unknown as Deps,
    {
      leaseSeconds: 60,
      pollMs: 10,
      batch: 10,
      anomaly: {
        run: (_db, timeoutMs) => {
          expect(timeoutMs).toBe(ANOMALY_SCAN_STATEMENT_MS);
          scannedAt.push(t - START);
          return run(t - START);
        },
      },
    },
    stop.signal,
    () => Promise.resolve(),
  );
  return { out, scannedAt };
};

it("scans at start-up, not again within the minute, again once the minute has passed; a quiet scan prints nothing", async () => {
  const M = ANOMALY_SCAN_EVERY_MS;
  const { scannedAt } = await drive([1_000, M - 1_001, 1, 10, M - 11, 1, 0], (at) =>
    Promise.resolve(at === M ? { alerts: 2, failedOrgs: ["org-b"] } : quiet),
  );
  expect(scannedAt).toEqual([0, M, 2 * M]);
  expect(lines).toEqual(["worker anomaly scan: alerts=2 failed_orgs=1 (org-b)"]);
  expect(errors).toEqual([]);
});

it("a failing scan is logged by class, is not tried again within the minute, and the jobs of both tenants still run", async () => {
  const M = ANOMALY_SCAN_EVERY_MS;
  runJob.mockResolvedValue(undefined);
  const failure = new Error("Failed query: secret postgres://u:p@h/db", {
    cause: Object.assign(new Error("secret"), { code: "57014" }),
  });
  const { out, scannedAt } = await drive(
    [0, 0, 1_000, M - 1_000, 0],
    (at) => (at === 0 ? Promise.reject(failure) : Promise.resolve(quiet)),
    [[job("j1", "org-a"), job("j2", "org-b")], [], [job("j3", "org-b")], [job("j4", "org-a")]],
  );
  expect(scannedAt).toEqual([0, M]);
  expect(out.jobs).toBe(4);
  expect(errors).toHaveLength(1);
  expect(errors[0]?.split("\n")[0]).toBe("worker anomaly scan failed: Error 57014");
  expect(errors.join("\n")).not.toContain("secret");
});

it("a scan that never returns delays the claim by the bounded wait only, and no second scan starts", async () => {
  const M = ANOMALY_SCAN_EVERY_MS;
  runJob.mockResolvedValue(undefined);
  const before = Date.now();
  const { out, scannedAt } = await drive([M, M, 0], () => new Promise<Scan>(() => undefined), [
    [job("j1", "org-a")],
    [job("j2", "org-b")],
  ]);
  expect(Date.now() - before).toBeLessThan(1_000);
  expect(scannedAt).toEqual([0]);
  expect(out.jobs).toBe(2);
  expect(errors).toEqual([]);
});

it("a stop signal during the scan ends the loop without a claim; without the setting the loop never scans", async () => {
  const stop = new AbortController();
  claimJobs.mockResolvedValue([]);
  setTimeout(() => {
    stop.abort();
  }, 20);
  const before = Date.now();
  const out = await runLoop(
    { db: {}, now: () => new Date(START) } as unknown as Deps,
    {
      leaseSeconds: 60,
      pollMs: 60_000,
      batch: 10,
      anomaly: { run: () => new Promise<Scan>(() => undefined) },
    },
    stop.signal,
    () => Promise.resolve(),
  );
  expect(Date.now() - before).toBeLessThan(1_000);
  expect(claimJobs).not.toHaveBeenCalled();
  expect(out.jobs).toBe(0);

  const { scanAnomalies } = await import("@levyrail/db");
  const stop2 = new AbortController();
  claimJobs.mockImplementation(() => {
    stop2.abort();
    return Promise.resolve([]);
  });
  await runLoop(
    { db: {}, now: () => new Date(START) } as unknown as Deps,
    { leaseSeconds: 60, pollMs: 10, batch: 10 },
    stop2.signal,
    () => Promise.resolve(),
  );
  expect(scanAnomalies).not.toHaveBeenCalled();
});
