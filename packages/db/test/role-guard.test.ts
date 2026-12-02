// Issue #514 / spec LEV-005 §1.3: the test of a runtime login, without a database. The cases on
// real roles are `apps/worker/test/role-guard.pg.test.ts` (and the API's own file).
import { describe, expect, it } from "vitest";
import { ROLE_REFUSED, ROLE_UNCHECKED, RoleGuardError, assertRuntimeLogin } from "../src/index.js";

const plain = { super: false, bypass: false, owner_member: false, privileged_member: false };
const answers = (rows: readonly Record<string, unknown>[]) => ({
  query: (() => Promise.resolve({ rows })) as never,
});
const outcome = (pool: Parameters<typeof assertRuntimeLogin>[0]) =>
  assertRuntimeLogin(pool, 20).then(
    () => "ok",
    (e: unknown) => {
      expect(e).toBeInstanceOf(RoleGuardError);
      return (e as Error).message;
    },
  );

describe("assertRuntimeLogin", () => {
  it("passes only when every row is plain false in all four columns", async () => {
    expect(await outcome(answers([plain]))).toBe("ok");
    expect(await outcome(answers([plain, plain]))).toBe("ok");
    for (const column of ["super", "bypass", "owner_member", "privileged_member"])
      for (const value of [true, null, undefined, "f", 0])
        expect(await outcome(answers([plain, { ...plain, [column]: value }]))).toBe(ROLE_REFUSED);
  });

  it("no row, a failed query and a query that never answers are 'could not run', with nothing of the error", async () => {
    expect(await outcome(answers([]))).toBe(ROLE_UNCHECKED);
    const failing = {
      query: (() =>
        Promise.reject(new Error("password authentication failed for user owner"))) as never,
    };
    expect(await outcome(failing)).toBe(ROLE_UNCHECKED);
    const hanging = { query: (() => new Promise(() => undefined)) as never };
    expect(await outcome(hanging)).toBe(ROLE_UNCHECKED);
  });

  it("a query that fails after the time is up is not an unhandled rejection", async () => {
    let fail: (e: Error) => void = () => undefined;
    const late = {
      query: (() =>
        new Promise((_resolve, reject) => {
          fail = reject;
        })) as never,
    };
    expect(await outcome(late)).toBe(ROLE_UNCHECKED);
    fail(new Error("connection terminated"));
    await new Promise((r) => setTimeout(r, 10));
  });
});
