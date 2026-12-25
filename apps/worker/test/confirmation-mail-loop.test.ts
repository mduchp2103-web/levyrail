// The loop and the wiring of the confirmation e-mails (ADR-034 §3.2): single flight, at most once per
// interval, never a gate for the jobs of any tenant, awaited for a bounded time on stop, and off
// without an e-mail sender. The database and the job runner are replaced; the loop is the real one.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const claimJobs = vi.fn();
const runJob = vi.fn();
vi.mock("@levyrail/db", async (actual) => ({
  ...(await actual<Record<string, unknown>>()),
  claimJobs,
  workerHeartbeat: vi.fn(),
  authHousekeeping: vi.fn(),
}));
vi.mock("../src/run.js", async (actual) => ({
  ...(await actual<Record<string, unknown>>()),
  assertJobBudget: () => undefined,
  enoughLeaseLeft: () => true,
  runJob,
}));
const { CHAT_SEND_EVERY_MS, CONFIRMATION_MAIL_PAUSE_MS, runLoop } = await import("../src/loop.js");
const { confirmationMailSettings } = await import("../src/main.js");
type Settings = Parameters<typeof runLoop>[1];
type Mail = NonNullable<Settings["confirmationMail"]>;

const quiet = { sent: 0, retry: 0, unknown: 0, failed: 0, unrecorded: 0 };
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
const drive = async (steps: readonly number[], confirmationMail: Mail, batch: unknown[] = []) => {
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
  const deps = { db: {}, now: () => new Date(t) } as unknown as Parameters<typeof runLoop>[0];
  return runLoop(deps, { leaseSeconds: 60, pollMs: 10, batch: 10, confirmationMail }, stop.signal, () => Promise.resolve()); // prettier-ignore
};

it("runs at start-up and once per interval; logs counts only when an e-mail was handled", async () => {
  const run = vi.fn<Mail["run"]>().mockResolvedValueOnce({ ...quiet, sent: 2, failed: 1 }).mockResolvedValue(quiet); // prettier-ignore
  await drive([1, 1, CHAT_SEND_EVERY_MS, 1], { run });
  expect(run).toHaveBeenCalledTimes(2);
  expect(lines).toEqual([
    "worker confirmation mail: sent=2 retry=0 unknown=0 failed=1 unrecorded=0",
  ]);
});

it("after an e-mail the provider did not take the next pass waits a minute, once", async () => {
  for (const bad of [{ unknown: 1 }, { retry: 1 }, { unrecorded: 1 }]) {
    const run = vi.fn<Mail["run"]>().mockResolvedValueOnce({ ...quiet, ...bad }).mockResolvedValue(quiet); // prettier-ignore
    await drive([1, CHAT_SEND_EVERY_MS, CONFIRMATION_MAIL_PAUSE_MS - CHAT_SEND_EVERY_MS - 9, 1], { run }); // prettier-ignore
    expect(run).toHaveBeenCalledTimes(1);
    run.mockClear();
    run.mockResolvedValueOnce({ ...quiet, ...bad });
    await drive([1, CONFIRMATION_MAIL_PAUSE_MS, CHAT_SEND_EVERY_MS, 1], { run });
    expect(run).toHaveBeenCalledTimes(3);
  }
});

it("a pass that hangs is one pass, never holds the jobs of two tenants, and is waited for a bounded time", async () => {
  const run = vi.fn<Mail["run"]>().mockReturnValue(new Promise(() => undefined));
  const out = await drive([CHAT_SEND_EVERY_MS, CHAT_SEND_EVERY_MS, 1], { run, stopWaitMs: 5 }, [
    job("1", "org-a"),
    job("2", "org-b"),
  ]);
  expect([run.mock.calls.length, out.jobs]).toEqual([1, 2]);
  // the pass is told when the loop stops
  expect(run.mock.calls[0]?.[1]()).toBe(true);
});

it("a pass in flight ends before the loop does, within its wait", async () => {
  let ended = false;
  const run = vi.fn<Mail["run"]>().mockImplementation(async () => {
    await new Promise((r) => setTimeout(r, 100));
    ended = true;
    return { sent: 1, retry: 0, unknown: 0, failed: 0, unrecorded: 0 };
  });
  await drive([1, 1], { run });
  expect(ended).toBe(true);
});

it("a pass that fails is reported by class only and tried again", async () => {
  const run = vi.fn<Mail["run"]>().mockRejectedValue(new Error("client@example.test"));
  await drive([CHAT_SEND_EVERY_MS, CHAT_SEND_EVERY_MS, 1], { run });
  expect(run.mock.calls.length).toBeGreaterThan(1);
  expect(errors.some((e) => e.startsWith("worker confirmation mail failed"))).toBe(true);
  expect(errors.join("\n")).not.toContain("client@example.test");
});

it("is off, said once, without an e-mail sender; on with one", () => {
  expect(confirmationMailSettings({ emailSender: null })).toBeUndefined();
  expect(errors).toEqual(["worker confirmation mail: off (no e-mail sender is configured)"]);
  const emailSender = { apiKey: "re_test", from: "a@b.example", appOrigin: "https://x.example" };
  expect(typeof confirmationMailSettings({ emailSender })?.run).toBe("function");
});
