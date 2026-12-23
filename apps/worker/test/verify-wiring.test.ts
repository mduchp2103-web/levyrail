// ADR-032 §3.4: the worker process always runs the verify-only pass, over the real claim function,
// with a lease from the worker's own (never below VERIFY_LEASE_SECONDS, never above 600).
import { expect, it, vi } from "vitest";
import { verifyLoopSettings } from "../src/main.js";
import { VERIFY_LEASE_SECONDS } from "../src/verify/verify-pass.js";

/** The parameters of the SQL a mocked `execute` was given (drizzle's `sql` chunks). */
const params = (q: unknown): unknown[] =>
  (q as { queryChunks: unknown[] }).queryChunks.filter(
    (c) => typeof c !== "object" || c === null || !("value" in c),
  );

const run = async (workerLease: number) => {
  const execute = vi.fn<(q: unknown) => Promise<{ rows: [] }>>(() => Promise.resolve({ rows: [] }));
  const s = verifyLoopSettings({ execute } as never, {} as never, { key: null }, workerLease);
  expect(await s.run({ execute } as never, () => false)).toBe(0);
  return execute.mock.calls.map(([q]) => params(q));
};

it("claims one job at a time with the verify lease: the default, or the worker's longer one", async () => {
  // Three lanes, each finding no job: three claims of one job each, nothing read.
  const short = await run(60);
  expect(short).toHaveLength(3);
  for (const p of short) expect(p).toEqual([1, VERIFY_LEASE_SECONDS]);
  for (const p of await run(300)) expect(p).toEqual([1, 300]);
});

it("the process hands that setting to the loop, with the worker's lease", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  expect(src).toMatch(
    /^\s*verify: verifyLoopSettings\(db, publicCheck, connector, config\.leaseSeconds\),/m,
  );
});
