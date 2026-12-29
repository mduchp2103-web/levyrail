// ADR-034 §3.3 (the loop part): each round runs the confirmation signing pass after the verification
// one. What it signed counts for the wait, and an error of either pass neither stops the other nor is
// lost. The database, the job runner and both passes are replaced; the loop under test is the real one.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const claimJobs = vi.fn();
const runVerificationSignPass = vi.fn();
const runConfirmationSignPass = vi.fn();
vi.mock("@levyrail/db", async (actual) => ({
  ...(await actual<Record<string, unknown>>()),
  claimJobs,
  workerHeartbeat: vi.fn(),
  authHousekeeping: vi.fn(),
  scanAnomalies: vi.fn(),
}));
vi.mock("../src/verification-sign-job.js", async (actual) => ({
  ...(await actual<Record<string, unknown>>()),
  runVerificationSignPass,
}));
vi.mock("../src/confirmation-sign-job.js", async (actual) => ({
  ...(await actual<Record<string, unknown>>()),
  runConfirmationSignPass,
}));

const { runLoop } = await import("../src/loop.js");
type Deps = Parameters<typeof runLoop>[0];

const deps = (on = true) =>
  ({
    db: {},
    now: () => new Date("2027-03-04T10:00:00Z"),
    signing: { gate: { on, key: null, refresh: () => Promise.resolve(on), turnOff: vi.fn() }, log: () => undefined }, // prettier-ignore
  }) as unknown as Deps;

let errors: string[];
beforeEach(() => {
  errors = [];
  for (const f of [claimJobs, runVerificationSignPass, runConfirmationSignPass]) f.mockReset();
  runVerificationSignPass.mockResolvedValue(0);
  runConfirmationSignPass.mockResolvedValue(0);
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    errors.push(a.map(String).join(" "));
  });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

/** Runs the loop for `rounds` rounds with no other job, and gives the rounds that ended in a wait. */
const run = async (rounds: number, d = deps()) => {
  const stop = new AbortController();
  let round = -1;
  claimJobs.mockImplementation(() => {
    if (++round >= rounds) stop.abort();
    return Promise.resolve([]);
  });
  const waits: number[] = [];
  await runLoop(d, { leaseSeconds: 60, pollMs: 10, batch: 10 }, stop.signal, () => {
    waits.push(round);
    return Promise.resolve();
  });
  return waits;
};

it("runs the confirmation pass each round, and goes straight on while either pass signs", async () => {
  runConfirmationSignPass.mockResolvedValueOnce(2);
  runVerificationSignPass.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
  expect(await run(3)).toEqual([2, 3]); // round 3 is the stop
  expect(runVerificationSignPass).toHaveBeenCalledTimes(3);
  expect(runConfirmationSignPass).toHaveBeenCalledTimes(3);
  const [, lease, batch, , stopped] = runConfirmationSignPass.mock.calls[0] as unknown[];
  expect([lease, batch, typeof stopped]).toEqual([60, 10, "function"]);
  expect(errors).toEqual([]);
});

it("an error of either pass is reported by class, and the other pass still runs", async () => {
  runVerificationSignPass.mockRejectedValueOnce(new Error("secret postgres://u:p@h/db"));
  runConfirmationSignPass.mockResolvedValueOnce(0);
  runConfirmationSignPass.mockRejectedValueOnce(new Error("secret postgres://u:p@h/db"));
  await run(2);
  expect(runVerificationSignPass).toHaveBeenCalledTimes(2);
  expect(runConfirmationSignPass).toHaveBeenCalledTimes(2);
  expect(errors).toHaveLength(2);
  expect(errors.every((e) => e.includes("signing"))).toBe(true);
  expect(errors.join("\n")).not.toContain("postgres://");
});

it("runs no pass while signing is off", async () => {
  await run(2, deps(false));
  expect(runVerificationSignPass).not.toHaveBeenCalled();
  expect(runConfirmationSignPass).not.toHaveBeenCalled();
});
