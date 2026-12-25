// ADR-032 §3.6 (the loop part): after each batch the loop runs one verification signing pass; it
// waits a poll only when both the batch and the pass were empty, a pass that throws is reported by
// class and never stops the loop, and no pass starts once the loop is stopped. The database, the
// job runner and the pass are replaced; the loop under test is the real one.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const claimJobs = vi.fn();
const runJob = vi.fn();
const runVerificationSignPass = vi.fn();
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
vi.mock("../src/verification-sign-job.js", async (actual) => ({
  ...(await actual<Record<string, unknown>>()),
  runVerificationSignPass,
}));

const { runLoop } = await import("../src/loop.js");
type Deps = Parameters<typeof runLoop>[0];

const START = Date.parse("2027-03-04T10:00:00Z");
// Two tenants: the loop treats their jobs alike.
const job = (id: string, org: string) => ({
  jobId: id,
  claimToken: `t-${id}`,
  orgId: org,
  kind: "dispatch",
  actionId: `a-${id}`,
});
const deps = () =>
  ({
    db: {},
    now: () => new Date(START),
    signing: { gate: { on: true, key: null, refresh: () => Promise.resolve(true), turnOff: vi.fn() }, log: () => undefined }, // prettier-ignore
  }) as unknown as Deps;

let errors: string[];
beforeEach(() => {
  errors = [];
  claimJobs.mockReset();
  runJob.mockReset();
  runJob.mockResolvedValue("done");
  runVerificationSignPass.mockReset();
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    errors.push(a.map(String).join(" "));
  });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

it("waits a poll only when both the batch and the signing pass were empty", async () => {
  const stop = new AbortController();
  // rounds: [jobs claimed, signed]: busy batch; signing only; both empty (wait); stop
  const rounds: [ReturnType<typeof job>[], number][] = [
    [[job("1", "org-a"), job("2", "org-b")], 0],
    [[], 2],
    [[], 0],
  ];
  let round = -1;
  claimJobs.mockImplementation(() => {
    round++;
    if (round >= rounds.length) {
      stop.abort();
      return Promise.resolve([]);
    }
    return Promise.resolve(rounds[round]?.[0] ?? []);
  });
  const seen: [number, number, boolean][] = [];
  runVerificationSignPass.mockImplementation(
    (_d: unknown, lease: number, batch: number, _r: unknown, stopped: () => boolean) => {
      seen.push([lease, batch, stopped()]);
      return Promise.resolve(rounds[round]?.[1] ?? 0);
    },
  );
  const waits: number[] = [];
  await runLoop(deps(), { leaseSeconds: 60, pollMs: 10, batch: 10 }, stop.signal, () => {
    waits.push(round);
    return Promise.resolve();
  });
  // no wait after round 0 (jobs) or round 1 (signed): the loop went straight on
  // and the last round (the stop) has no pass, so it ends with an empty wait
  expect(waits).toEqual([2, 3]);
  expect(runVerificationSignPass).toHaveBeenCalledTimes(3);
  // the pass gets the loop's lease, batch and a live stop check
  expect(seen[0]).toEqual([60, 10, false]);
});

it("a signing pass that throws is reported by class and never stops the loop; the jobs of both tenants still run", async () => {
  const stop = new AbortController();
  let polls = 0;
  claimJobs.mockImplementation(() => {
    if (polls++ > 1) {
      stop.abort();
      return Promise.resolve([]);
    }
    return Promise.resolve([job(`${polls}a`, "org-a"), job(`${polls}b`, "org-b")]);
  });
  runVerificationSignPass.mockRejectedValue(new Error("secret postgres://u:p@h/db"));
  const out = await runLoop(deps(), { leaseSeconds: 60, pollMs: 10, batch: 10 }, stop.signal, () =>
    Promise.resolve(),
  );
  expect(out.jobs).toBe(4);
  expect(runVerificationSignPass).toHaveBeenCalledTimes(2);
  expect(errors.some((e) => e.includes("signing"))).toBe(true);
  expect(errors.join("\n")).not.toContain("postgres://");
});

it("no signing pass starts once the loop is stopped", async () => {
  const stop = new AbortController();
  claimJobs.mockImplementation(() => Promise.resolve([job("1", "org-a"), job("2", "org-b")]));
  runJob.mockImplementation(() => {
    stop.abort(); // stopped while the batch runs
    return Promise.resolve("done");
  });
  await runLoop(deps(), { leaseSeconds: 60, pollMs: 10, batch: 10 }, stop.signal, () =>
    Promise.resolve(),
  );
  expect(runVerificationSignPass).not.toHaveBeenCalled();
});
