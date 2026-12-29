// ADR-038 §2.7, worker wiring: the loop starts the lane of the public checks like the verify-only pass,
// single flight, and neither waits for the other. The database and the job runner are replaced.
import { afterEach, expect, it, vi } from "vitest";

const claimJobs = vi.fn();
vi.mock("@levyrail/db", () => ({ claimJobs, workerHeartbeat: vi.fn(), authHousekeeping: vi.fn() }));
vi.mock("../src/run.js", () => ({
  assertJobBudget: () => undefined,
  enoughLeaseLeft: () => true,
  kindsFor: () => ["dispatch"],
  runJob: vi.fn(),
}));

const { runLoop } = await import("../src/loop.js");
type Deps = Parameters<typeof runLoop>[0];
afterEach(() => vi.restoreAllMocks());

const drive = async (publicRun: () => Promise<number>, polls = 4) => {
  const errors: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    errors.push(a.map(String).join(" "));
  });
  let t = Date.parse("2027-03-04T10:00:00Z");
  let poll = 0;
  const stop = new AbortController();
  claimJobs.mockImplementation(async () => {
    t += 1000;
    if (++poll >= polls) stop.abort();
    await new Promise((r) => setTimeout(r, 0));
    return [];
  });
  const starts = { verify: 0, publicChecks: 0 };
  await runLoop(
    { db: {}, now: () => new Date(t) } as unknown as Deps,
    {
      leaseSeconds: 60,
      pollMs: 1000,
      batch: 10,
      verify: { stopWaitMs: 0, run: () => Promise.resolve((starts.verify++, 0)) },
      publicChecks: { stopWaitMs: 20, run: () => (starts.publicChecks++, publicRun()) },
    },
    stop.signal,
    () => Promise.resolve(),
  );
  return { starts, errors };
};

it("runs once per poll beside the customers' pass", async () => {
  const { starts, errors } = await drive(() => Promise.resolve(0));
  expect(starts).toEqual({ verify: 4, publicChecks: 4 });
  expect(errors).toEqual([]);
});

it("a read that hangs holds its own lane only, and a stop does not wait for it without end", async () => {
  const { starts } = await drive(() => new Promise<number>(() => undefined));
  expect(starts).toEqual({ verify: 4, publicChecks: 1 });
});

it("a pass that fails is said by class only and starts again", async () => {
  const { starts, errors } = await drive(() => Promise.reject(new Error("https://a.example/x")));
  expect(starts.publicChecks).toBe(4);
  expect(errors.length).toBeGreaterThan(0);
  expect(errors.every((e) => e.includes("public check") && !e.includes("a.example"))).toBe(true);
});
