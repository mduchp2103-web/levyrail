// The loop and the wiring of the confirmation e-mails (ADR-034 §3.2): single flight, at most once per
// interval, never a gate for the jobs of any tenant, awaited for a bounded time on stop, and off
// without an e-mail sender. The database and the job runner are replaced; the loop is the real one.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const claimJobs = vi.fn();
const runJob = vi.fn();
const claimConfirmationMail = vi.fn();
const finishConfirmationMail = vi.fn();
vi.mock("@levyrail/db", async (actual) => ({
  ...(await actual<Record<string, unknown>>()),
  claimJobs,
  claimConfirmationMail,
  finishConfirmationMail,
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
  for (const f of [runJob, claimConfirmationMail, finishConfirmationMail]) f.mockReset();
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
  const began = Date.now();
  const out = await drive([CHAT_SEND_EVERY_MS, CHAT_SEND_EVERY_MS, 1], { run, stopWaitMs: 5 }, [
    job("1", "org-a"),
    job("2", "org-b"),
  ]);
  expect([run.mock.calls.length, out.jobs]).toEqual([1, 2]);
  expect(Date.now() - began).toBeLessThan(5_000); // its own wait, not the default of 15 s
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

it("a pass that fails is reported by class only, and tried again after a minute", async () => {
  const run = vi.fn<Mail["run"]>().mockRejectedValue(new Error("client@example.test"));
  // its claim may have been committed: each try can cost one e-mail that is never sent again
  await drive([1, CHAT_SEND_EVERY_MS, 1], { run });
  expect(run).toHaveBeenCalledTimes(1);
  run.mockClear();
  await drive([1, CONFIRMATION_MAIL_PAUSE_MS, 1], { run });
  expect(run).toHaveBeenCalledTimes(2);
  expect(errors.some((e) => e.startsWith("worker confirmation mail failed"))).toBe(true);
  expect(errors.join("\n")).not.toContain("client@example.test");
});

it("is off, said once, without an e-mail sender; on with one", () => {
  expect(confirmationMailSettings({ emailSender: null })).toBeUndefined();
  expect(errors).toEqual(["worker confirmation mail: off (no e-mail sender is configured)"]);
  const emailSender = { apiKey: "re_test", from: "a@b.example", appOrigin: "https://x.example" };
  expect(typeof confirmationMailSettings({ emailSender })?.run).toBe("function");
});

it("as wired: one e-mail per claim with the link of the configured app, at most 20 a pass, none once stopped", async () => {
  const mail = (n: number) => ({
    requestId: `r-${String(n)}`,
    attempt: 1,
    email: `client${String(n)}@example.test`,
    agencyName: n % 2 === 0 ? "Studio Nord" : "Studio Sud",
    withdraws: false,
    expiresAt: new Date("2027-01-08T09:30:00Z"),
  });
  let n = 0;
  claimConfirmationMail.mockImplementation(() => Promise.resolve(mail(n++)));
  finishConfirmationMail.mockResolvedValue("recorded");
  const sent: { url: string; body: Record<string, unknown> }[] = [];
  const fetchFn = vi.fn((url: unknown, init?: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(init?.body as string) as Record<string, unknown> }); // prettier-ignore
    return Promise.resolve(Response.json({ id: `m-${String(n)}` }));
  });
  const emailSender = { apiKey: "re_test", from: "a@b.example", appOrigin: "https://x.example" };
  const run = confirmationMailSettings({ emailSender }, fetchFn)?.run;
  const db = Object.create(null) as Parameters<Mail["run"]>[0];
  expect(await run?.(db, () => false)).toEqual({ ...quiet, sent: 20 });
  expect(sent).toHaveLength(20);
  for (const [i, m] of sent.entries()) {
    expect(m.body["from"]).toBe("a@b.example");
    expect([m.body["to"]].flat()).toEqual([`client${String(i)}@example.test`]);
    const links = String(m.body["text"]).match(/https?:\/\/\S+/g) ?? [];
    expect(links).toHaveLength(1);
    expect(links[0]).toMatch(/^https:\/\/x\.example\/confirm#[A-Za-z0-9_-]{22}$/);
  }
  expect(new Set(sent.map((m) => String(m.body["text"]))).size).toBe(20);
  // stopped after the first
  let asked = 0;
  expect(await run?.(db, () => asked++ > 0)).toEqual({ ...quiet, sent: 1 });
  // a verdict that the database does not take is counted as such
  finishConfirmationMail.mockResolvedValue("stale");
  asked = 0;
  expect(await run?.(db, () => asked++ > 0)).toEqual({ ...quiet, unrecorded: 1 });
});
