// LEV-006 housekeeping spec §4–§5: the loop sweeps the sign-in tables at start-up and then at
// most once per hour, single flight; a failure is logged by class and never stops or delays the
// jobs. The database and the job runner are replaced; the loop under test is the real one.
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

const { runLoop, HOUSEKEEPING_EVERY_MS, HOUSEKEEPING_STATEMENT_MS } =
  await import("../src/loop.js");
type Deps = Parameters<typeof runLoop>[0];

const START = Date.parse("2027-03-04T10:00:00Z");
const counts = {
  magicLinkTokens: 3,
  rateLimitBuckets: 2,
  sessions: 1,
  authEvents: 4,
  oauthFlows: 5,
  chatLinkCodes: 6,
  emailChecks: 7,
};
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

/**
 * Runs the loop over the given clock steps: one claim per step, the clock moved by the step
 * during the claim. Returns the clock readings at which the sweep was started.
 */
const drive = async (
  steps: readonly number[],
  run: (at: number) => Promise<typeof counts>,
  batches: readonly unknown[][] = [],
) => {
  let t = START;
  let poll = 0;
  const sweptAt: number[] = [];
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
      housekeeping: {
        run: (_db, timeoutMs) => {
          expect(timeoutMs).toBe(HOUSEKEEPING_STATEMENT_MS);
          sweptAt.push(t - START);
          return run(t - START);
        },
      },
    },
    stop.signal,
    () => Promise.resolve(),
  );
  return { out, sweptAt };
};

it("sweeps at start-up, not again within the hour, again once the hour has passed", async () => {
  const H = HOUSEKEEPING_EVERY_MS;
  const { sweptAt } = await drive([1_000, H - 1_001, 1, 10, H - 11, 1, 0], () =>
    Promise.resolve(counts),
  );
  expect(sweptAt).toEqual([0, H, 2 * H]);
  expect(lines).toEqual(
    Array(3).fill(
      "worker housekeeping: magic_link_tokens=3 rate_limit_buckets=2 sessions=1 auth_events=4 oauth_flows=5 chat_link_codes=6 email_checks=7",
    ),
  );
  expect(errors).toEqual([]);
});

it("a failing sweep is logged by class, is not tried again within the hour, and the jobs of both tenants still run", async () => {
  const H = HOUSEKEEPING_EVERY_MS;
  runJob.mockResolvedValue(undefined);
  const failure = new Error("Failed query: secret postgres://u:p@h/db", {
    cause: Object.assign(new Error("secret"), { code: "57014" }),
  });
  const { out, sweptAt } = await drive(
    [0, 0, 1_000, H - 1_000, 0],
    (at) => (at === 0 ? Promise.reject(failure) : Promise.resolve(counts)),
    [[job("j1", "org-a"), job("j2", "org-b")], [], [job("j3", "org-b")], [job("j4", "org-a")]],
  );
  expect(sweptAt).toEqual([0, H]);
  expect(out.jobs).toBe(4);
  expect(runJob.mock.calls.map(([, j]) => (j as { jobId: string }).jobId)).toEqual([
    "j1",
    "j2",
    "j3",
    "j4",
  ]);
  expect(errors).toHaveLength(1);
  expect(errors[0]?.split("\n")[0]).toBe("worker housekeeping failed: Error 57014");
  expect(errors.join("\n")).not.toContain("secret");
  expect(lines).toHaveLength(1);
});

it("a sweep that never returns delays the claim by the bounded wait only, and no second sweep starts", async () => {
  const H = HOUSEKEEPING_EVERY_MS;
  runJob.mockResolvedValue(undefined);
  const before = Date.now();
  const { out, sweptAt } = await drive(
    [H, H, 0],
    () => new Promise<typeof counts>(() => undefined),
    [[job("j1", "org-a")], [job("j2", "org-b")]],
  );
  // pollMs is 10: the loop waited about that long once, not once per poll.
  expect(Date.now() - before).toBeLessThan(1_000);
  expect(sweptAt).toEqual([0]);
  expect(out.jobs).toBe(2);
  expect(lines).toEqual([]);
  expect(errors).toEqual([]);
});

it("a clock that stepped backwards sweeps again at once", async () => {
  const { sweptAt } = await drive([-5_000, 1_000, 0], () => Promise.resolve(counts));
  expect(sweptAt).toEqual([0, -5_000]);
});

it("a stop signal during the sweep ends the loop without a claim", async () => {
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
      housekeeping: { run: () => new Promise<typeof counts>(() => undefined) },
    },
    stop.signal,
    () => Promise.resolve(),
  );
  // Not the bounded wait of 2 s: the signal ends the wait.
  expect(Date.now() - before).toBeLessThan(1_000);
  expect(claimJobs).not.toHaveBeenCalled();
  expect(out.jobs).toBe(0);
});

it("without the setting the loop never sweeps", async () => {
  const stop = new AbortController();
  claimJobs.mockImplementation(() => {
    stop.abort();
    return Promise.resolve([]);
  });
  await runLoop(
    { db: {}, now: () => new Date(START) } as unknown as Deps,
    { leaseSeconds: 60, pollMs: 10, batch: 10 },
    stop.signal,
    () => Promise.resolve(),
  );
  expect(lines).toEqual([]);
  expect(errors).toEqual([]);
});
