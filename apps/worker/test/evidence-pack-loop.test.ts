// The loop and the wiring of the evidence packs (ADR-034 §4.2): only while signing is on, single flight,
// at most once per interval, never a gate for the jobs of any tenant, awaited for a bounded time on stop.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const claimJobs = vi.fn();
const runJob = vi.fn();
vi.mock("@levyrail/db", async (actual) => ({
  ...(await actual<Record<string, unknown>>()),
  claimJobs,
  claimVerificationSignJobs: () => Promise.resolve([]),
  claimConfirmationSignJobs: () => Promise.resolve([]),
  workerHeartbeat: vi.fn(),
  authHousekeeping: vi.fn(),
}));
vi.mock("../src/run.js", async (actual) => ({
  ...(await actual<Record<string, unknown>>()),
  assertJobBudget: () => undefined,
  enoughLeaseLeft: () => true,
  runJob,
}));
const { EVIDENCE_PACK_EVERY_MS, runLoop } = await import("../src/loop.js");
const { evidencePackSettings } = await import("../src/main.js");
type Packs = NonNullable<Parameters<typeof runLoop>[1]["evidencePacks"]>;

const job = (id: string, org: string) => ({ jobId: id, claimToken: id, orgId: org, kind: "dispatch", actionId: id }); // prettier-ignore
let errors: string[];
let lines: string[];
beforeEach(() => {
  errors = [];
  lines = [];
  runJob.mockReset();
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    errors.push(a.map(String).join(" "));
  });
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    lines.push(a.map(String).join(" "));
  });
});
afterEach(() => vi.restoreAllMocks());

/** One claim per step; the clock moves by the step. Returns the jobs run. */
const drive = async (
  steps: readonly number[],
  evidencePacks: Packs,
  batch: unknown[] = [],
  on = true,
) => {
  // prettier-ignore
  let t = 1_000_000;
  let poll = 0;
  const stop = new AbortController();
  claimJobs.mockImplementation(async () => {
    t += steps[poll] ?? 0;
    const last = ++poll >= steps.length;
    await new Promise((r) => setTimeout(r, 0));
    if (last) stop.abort();
    return poll === 1 ? batch : [];
  });
  const gate = { on, key: null, refresh: () => Promise.resolve(on) };
  const deps = { db: {}, now: () => new Date(t), signing: { gate, log: () => undefined } } as unknown as Parameters<typeof runLoop>[0]; // prettier-ignore
  return runLoop(deps, { leaseSeconds: 60, pollMs: 10, batch: 10, evidencePacks }, stop.signal, () => Promise.resolve()); // prettier-ignore
};

it("runs at start-up and once per interval while signing is on, and never while it is off", async () => {
  const run = vi.fn<Packs["run"]>().mockResolvedValue(0);
  const steps = [1, 1, EVIDENCE_PACK_EVERY_MS, 1];
  await drive(steps, { run });
  expect(run).toHaveBeenCalledTimes(2);
  run.mockClear();
  await drive(steps, { run }, [], false);
  expect(run).not.toHaveBeenCalled();
});

it("while passes find jobs, the next starts at the next poll: a long queue does not wait an interval per pass", async () => {
  const run = vi.fn<Packs["run"]>().mockResolvedValueOnce(5).mockResolvedValueOnce(2).mockResolvedValue(0); // prettier-ignore
  await drive([1, 1, 1, 1, 1, 1], { run });
  expect(run).toHaveBeenCalledTimes(3);
  expect(lines).toEqual(["worker evidence packs: claimed=5", "worker evidence packs: claimed=2"]);
});

it("a pass that hangs is one pass, never holds the jobs of two tenants, and is waited for a bounded time", async () => {
  const run = vi.fn<Packs["run"]>().mockReturnValue(new Promise(() => undefined));
  const steps = [EVIDENCE_PACK_EVERY_MS, EVIDENCE_PACK_EVERY_MS, 1];
  const out = await drive(steps, { run, stopWaitMs: 5 }, [job("1", "org-a"), job("2", "org-b")]);
  expect([run.mock.calls.length, out.jobs]).toEqual([1, 2]);
  // the pass is told when the loop stops
  expect(run.mock.calls[0]?.[2]()).toBe(true);
});

it("a pass in flight ends before the loop does, within its wait", async () => {
  let ended = false;
  const run = vi.fn<Packs["run"]>().mockImplementation(async () => {
    await new Promise((r) => setTimeout(r, 100));
    ended = true;
    return 1;
  });
  await drive([1, 1], { run });
  expect(ended).toBe(true);
});

it("a pass, or one job of it, that fails is reported by class only; the pass is tried again", async () => {
  const run = vi.fn<Packs["run"]>().mockImplementation((_deps, onError) => {
    onError(new Error("a tenant's title"));
    return Promise.reject(new Error("a tenant's title"));
  });
  await drive([EVIDENCE_PACK_EVERY_MS, EVIDENCE_PACK_EVERY_MS, 1], { run });
  expect(run.mock.calls.length).toBeGreaterThan(1);
  expect(errors.filter((e) => e.startsWith("worker evidence packs failed")).length).toBeGreaterThan(1); // prettier-ignore
  expect(errors.join("\n")).not.toContain("a tenant's title");
});

it("is off, said once, without the issuer or a valid dashboard address; a wrong currency stops the start", () => {
  const env = { LEVYRAIL_RECEIPT_ISSUER: "https://api.x.example" };
  const appOrigin = "https://app.x.example";
  expect(typeof evidencePackSettings({ appOrigin }, env)?.run).toBe("function");
  expect(errors).toEqual([]);
  for (const [a, e] of [
    [appOrigin, {}],
    [null, env],
    ["https://app.x.example/", env],
  ] as const)
    // prettier-ignore
    expect(evidencePackSettings({ appOrigin: a }, e)).toBeUndefined();
  expect(errors).toHaveLength(3);
  expect(errors[0]).toMatch(/^worker evidence packs: off/);
  expect(() => evidencePackSettings({ appOrigin }, { ...env, LEVYRAIL_COST_CURRENCY: "usd" })).toThrow("three-letter"); // prettier-ignore
});
