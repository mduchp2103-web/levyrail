// #1268 review nit, carried in #1234 step 1: a worker stopped while the role question was being
// answered does not start, whichever wait it was in. Both waits share one loop.
import { describe, expect, it } from "vitest";
import { ROLE_UNCHECKED } from "@levyrail/db";
import { awaitRuntimeLogin, awaitWorkerRole } from "../src/role-guard.js";

const passing = {
  login: [
    { super: false, bypass: false, owner_member: false, privileged_member: false },
    { super: false, bypass: false, owner_member: false, privileged_member: false },
  ],
  worker: [{ effective: true, either: true }],
};

/** A pool that answers `rows` and, while answering, the worker is stopped. */
function stoppingPool(rows: readonly Record<string, unknown>[], stop: AbortController) {
  const state = { calls: 0 };
  return {
    state,
    query: (() => {
      state.calls += 1;
      stop.abort();
      return Promise.resolve({ rows });
    }) as never,
  };
}

describe.each([
  ["awaitRuntimeLogin", awaitRuntimeLogin, passing.login],
  ["awaitWorkerRole", awaitWorkerRole, passing.worker],
] as const)("%s", (_name, wait, rows) => {
  it.each(["staging", "production"] as const)(
    "%s: a passing answer that arrives after the stop does not start the worker",
    async (env) => {
      const stop = new AbortController();
      const p = stoppingPool(rows, stop);
      expect(await wait(p, env, stop.signal, { retryMs: 1, timeoutMs: 20 })).toBe(false);
      expect(p.state.calls).toBe(1);
    },
  );

  it("staging: the same passing answer with no stop starts it, and nothing is logged", async () => {
    const lines: string[] = [];
    const p = { query: (() => Promise.resolve({ rows })) as never };
    expect(
      await wait(p, "staging", new AbortController().signal, {
        retryMs: 1,
        timeoutMs: 20,
        log: (l: string) => lines.push(l),
      }),
    ).toBe(true);
    expect(lines.filter((l) => l.startsWith(ROLE_UNCHECKED))).toEqual([]);
  });
});
