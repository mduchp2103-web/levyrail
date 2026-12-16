// ADR-018a §2.2 and §4 test 5 (the loop part): with no usable key the loop still claims and runs
// the other jobs of both tenants, never claims a signing job (no growing claim count), reads the
// key's row before a claim at most as the gate allows, and claims signing jobs once the gate is on.
// The database and the job runner are replaced; the loop and kindsFor under test are the real ones.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const claimJobs = vi.fn();
const runJob = vi.fn();
vi.mock("@levyrail/db", async (actual) => ({
  ...(await actual<Record<string, unknown>>()),
  claimJobs,
  workerHeartbeat: vi.fn(),
  authHousekeeping: vi.fn(),
  scanAnomalies: vi.fn(),
}));
vi.mock("../src/run.js", async (actual) => ({
  ...(await actual<Record<string, unknown>>()),
  assertJobBudget: () => undefined,
  enoughLeaseLeft: () => true,
  runJob,
}));

const { runLoop } = await import("../src/loop.js");
type Deps = Parameters<typeof runLoop>[0];

const START = Date.parse("2027-03-04T10:00:00Z");
const job = (id: string, org: string, kind = "dispatch") => ({
  jobId: id,
  claimToken: `t-${id}`,
  orgId: org,
  kind,
  actionId: `a-${id}`,
});

beforeEach(() => {
  claimJobs.mockReset();
  runJob.mockReset();
  runJob.mockResolvedValue("done");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

it("signing off: other jobs of both tenants run, signing jobs are never claimed; once the gate turns on they are", async () => {
  let t = START;
  const db = { marker: "db" };
  let on = false;
  const refreshed: number[] = [];
  const gate = {
    get on() {
      return on;
    },
    key: null,
    refresh: vi.fn((_d: unknown, now: Date) => {
      refreshed.push(now.getTime() - START);
      // The row checks out from the third claim on.
      if (refreshed.length >= 3) on = true;
      return Promise.resolve(on);
    }),
    turnOff: vi.fn(),
  };
  const kinds: string[][] = [];
  const batches = [
    [job("1", "org-a"), job("2", "org-b")],
    [job("3", "org-b")],
    [job("4", "org-a", "receipt_sign"), job("5", "org-b", "receipt_sign")],
  ];
  let poll = 0;
  const stop = new AbortController();
  claimJobs.mockImplementation(
    (_db: unknown, _at: Date, _lease: number, _batch: number, k: string[]) => {
      kinds.push(k);
      // One more (empty) claim after the last batch stops the loop: it stops between jobs.
      if (poll >= batches.length) {
        stop.abort();
        return Promise.resolve([]);
      }
      if (poll > 0) t += 1_000;
      return Promise.resolve(batches[poll++] ?? []);
    },
  );
  const out = await runLoop(
    {
      db,
      now: () => new Date(t),
      signing: { gate, log: () => undefined },
    } as unknown as Deps,
    { leaseSeconds: 60, pollMs: 10, batch: 10 },
    stop.signal,
    () => Promise.resolve(),
  );
  // The gate is asked before every claim.
  expect(gate.refresh).toHaveBeenCalledTimes(4);
  // Asserted here, not inside the mock: the loop catches what refresh throws.
  for (const c of gate.refresh.mock.calls) expect(c[0]).toBe(db);
  expect(refreshed.slice(0, 3)).toEqual([0, 0, 1_000]);
  // While off: no signing kind in the claim; the other jobs of both tenants ran.
  for (const k of kinds.slice(0, 2)) {
    expect(k).not.toContain("receipt_sign");
    expect(k).not.toContain("receipt_resign");
    expect(k).toContain("dispatch");
  }
  // On: signing jobs are claimed and run.
  expect(kinds[2]).toEqual(expect.arrayContaining(["receipt_sign", "receipt_resign"]));
  expect(runJob.mock.calls.map((c) => (c[1] as { jobId: string }).jobId)).toEqual([
    "1",
    "2",
    "3",
    "4",
    "5",
  ]);
  expect(out.jobs).toBe(5);
});

it("a gate whose refresh throws never stops the loop: logged by class, jobs still run", async () => {
  const errors: string[] = [];
  vi.mocked(console.error).mockImplementation((...a: unknown[]) => {
    errors.push(a.map(String).join(" "));
  });
  const gate = {
    on: false,
    key: null,
    refresh: vi.fn(() => Promise.reject(new Error("secret postgres://u:p@h/db"))),
    turnOff: vi.fn(),
  };
  const stop = new AbortController();
  let polls = 0;
  claimJobs.mockImplementation(() => {
    if (polls++ > 0) {
      stop.abort();
      return Promise.resolve([]);
    }
    return Promise.resolve([job("1", "org-a"), job("2", "org-b")]);
  });
  const out = await runLoop(
    {
      db: {},
      now: () => new Date(START),
      signing: { gate, log: () => undefined },
    } as unknown as Deps,
    { leaseSeconds: 60, pollMs: 10, batch: 10 },
    stop.signal,
    () => Promise.resolve(),
  );
  expect(out.jobs).toBe(2);
  expect(errors.join("\n")).not.toContain("postgres://");
  expect(errors.some((e) => e.includes("signing"))).toBe(true);
});
