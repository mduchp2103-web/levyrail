// ADR-015 §2.4 (issue #689), worker half: the wait for a database role that is the worker's.
// Fails closed: only the explicit answer "effective: true" lets the worker go on.
import { describe, expect, it } from "vitest";
import { ROLE_UNCHECKED, WORKER_ROLE_REQUIRED } from "@levyrail/db";
import { awaitWorkerRole } from "../src/role-guard.js";

const worker = { effective: true, either: true };
type Answer = "fail" | "hang" | readonly Record<string, unknown>[];

/** A pool whose n-th query gives the n-th answer (the last one repeats). */
function pool(answers: readonly Answer[]) {
  const state = { calls: 0 };
  return {
    state,
    query: (() => {
      const a = answers[Math.min(state.calls, answers.length - 1)];
      state.calls += 1;
      if (a === "fail")
        return Promise.reject(new Error("connect ECONNREFUSED 10.1.2.3:5432 user=owner"));
      if (a === "hang") return new Promise(() => undefined);
      return Promise.resolve({ rows: a });
    }) as never,
  };
}
const fast = { retryMs: 1, timeoutMs: 20 };
const now = () => new AbortController().signal;

describe("awaitWorkerRole (worker)", () => {
  it("development: no question is asked, whatever the database would say", async () => {
    const p = pool([[{ effective: false, either: false }]]);
    expect(await awaitWorkerRole(p, "development", now())).toBe(true);
    expect(p.state.calls).toBe(0);
  });

  it.each(["staging", "production"] as const)(
    "%s: the question is always asked, and the worker's role passes at once",
    async (env) => {
      const p = pool([[worker]]);
      expect(await awaitWorkerRole(p, env, now(), fast)).toBe(true);
      expect(p.state.calls).toBe(1);
    },
  );

  it.each(["staging", "production"] as const)(
    "%s: a role that is not the worker's is refused with the fixed message",
    async (env) => {
      const p = pool([[{ effective: false, either: false }]]);
      const err = await awaitWorkerRole(p, env, now(), fast).catch((e: unknown) => e);
      expect((err as Error).name).toBe("RoleGuardError");
      expect((err as Error).message).toBe(WORKER_ROLE_REQUIRED);
      expect(p.state.calls).toBe(1);
    },
  );

  it.each([
    ["a member that did not start in the group", { effective: false, either: true }],
    ["a null answer", { effective: null, either: true }],
    ["a text answer", { effective: "t", either: true }],
    ["a number", { effective: 1, either: true }],
    ["a missing column", { either: true }],
  ])("production: %s is refused, never taken as yes", async (_name, row) => {
    const p = pool([[row]]);
    await expect(awaitWorkerRole(p, "production", now(), fast)).rejects.toThrow(
      WORKER_ROLE_REQUIRED,
    );
  });

  it("a question that cannot be answered is asked again, said once, and nothing of the error is printed", async () => {
    const lines: string[] = [];
    const p = pool(["fail", "hang", [], [worker]]);
    const ok = await awaitWorkerRole(p, "production", now(), {
      ...fast,
      log: (l) => lines.push(l),
    });
    expect(ok).toBe(true);
    expect(p.state.calls).toBe(4);
    expect(lines).toEqual([`${ROLE_UNCHECKED}: no job is claimed until it can`]);
  });

  it("a later try that finds another role throws", async () => {
    const p = pool(["fail", [{ effective: false, either: false }]]);
    await expect(
      awaitWorkerRole(p, "production", now(), { ...fast, log: () => 0 }),
    ).rejects.toThrow(WORKER_ROLE_REQUIRED);
  });

  it("a stop while it waits ends the wait with false: the role was never tested", async () => {
    const stop = new AbortController();
    const p = pool(["fail"]);
    const waiting = awaitWorkerRole(p, "production", stop.signal, {
      retryMs: 60_000,
      timeoutMs: 20,
      log: () => 0,
    });
    await new Promise((r) => setTimeout(r, 30));
    stop.abort();
    expect(await waiting).toBe(false);
    expect(p.state.calls).toBe(1);
  });

  it("a stop before the first question: nothing is asked", async () => {
    const stop = new AbortController();
    stop.abort();
    const p = pool([[worker]]);
    expect(await awaitWorkerRole(p, "production", stop.signal, fast)).toBe(false);
    expect(p.state.calls).toBe(0);
  });
});
