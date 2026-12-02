// Issue #514 / spec LEV-005 §1.3, worker half: the wait for a tested database login.
import { describe, expect, it } from "vitest";
import { ROLE_REFUSED, ROLE_UNCHECKED } from "@levyrail/db";
import { awaitRuntimeLogin } from "../src/role-guard.js";

const plain = { super: false, bypass: false, owner_member: false, privileged_member: false };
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

describe("awaitRuntimeLogin (worker)", () => {
  it("development: no question is asked", async () => {
    const p = pool(["fail"]);
    expect(await awaitRuntimeLogin(p, "development", new AbortController().signal)).toBe(true);
    expect(p.state.calls).toBe(0);
  });

  it.each(["staging", "production"] as const)("%s: a plain login passes at once", async (env) => {
    const p = pool([[plain, plain]]);
    expect(await awaitRuntimeLogin(p, env, new AbortController().signal, fast)).toBe(true);
    expect(p.state.calls).toBe(1);
  });

  it.each([
    ["superuser", { ...plain, super: true }],
    ["BYPASSRLS", { ...plain, bypass: true }],
    ["owner or member of it", { ...plain, owner_member: true }],
    ["member of a privileged role", { ...plain, privileged_member: true }],
    ["a null answer", { ...plain, bypass: null }],
    ["a text answer", { ...plain, super: "f" }],
    ["a missing column", { super: false, bypass: false, owner_member: false }],
  ])("production: %s is refused with the fixed message", async (_name, row) => {
    // The role in effect counts as well as the login: one bad row of two refuses.
    const p = pool([[plain, row]]);
    const err = await awaitRuntimeLogin(p, "production", new AbortController().signal, fast).catch(
      (e: unknown) => e,
    );
    expect((err as Error).name).toBe("RoleGuardError");
    expect((err as Error).message).toBe(ROLE_REFUSED);
  });

  it("a test that cannot run is tried again, said once, and nothing of the error is printed", async () => {
    const lines: string[] = [];
    const p = pool(["fail", "hang", [], [plain]]);
    const ok = await awaitRuntimeLogin(p, "production", new AbortController().signal, {
      ...fast,
      log: (l) => lines.push(l),
    });
    expect(ok).toBe(true);
    expect(p.state.calls).toBe(4);
    expect(lines).toEqual([`${ROLE_UNCHECKED}: no job is claimed until it can`]);
  });

  it("a later try that finds a privileged login throws", async () => {
    const p = pool(["fail", [{ ...plain, super: true }]]);
    await expect(
      awaitRuntimeLogin(p, "production", new AbortController().signal, { ...fast, log: () => 0 }),
    ).rejects.toThrow(ROLE_REFUSED);
  });

  it("a stop while it waits ends the wait with false: the login was never tested", async () => {
    const stop = new AbortController();
    const p = pool(["fail"]);
    const waiting = awaitRuntimeLogin(p, "production", stop.signal, {
      retryMs: 60_000,
      timeoutMs: 20,
      log: () => 0,
    });
    await new Promise((r) => setTimeout(r, 30));
    stop.abort();
    expect(await waiting).toBe(false);
    expect(p.state.calls).toBe(1);
  });
});
