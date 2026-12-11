// ADR-015 §2.4: the two start-up questions about `levyrail_worker`, without a database. The cases
// on real roles are in `worker-role.pg.test.ts`.
import { describe, expect, it } from "vitest";
import {
  ROLE_UNCHECKED,
  RoleGuardError,
  WORKER_ROLE_REFUSED,
  WORKER_ROLE_REQUIRED,
  assertNotWorkerRole,
  assertWorkerRole,
} from "../src/index.js";

type Pool = Parameters<typeof assertWorkerRole>[0];
const answers = (rows: readonly Record<string, unknown>[]): Pool => ({
  query: (() => Promise.resolve({ rows })) as never,
});
const outcome = (check: Promise<void>) =>
  check.then(
    () => "ok",
    (e: unknown) => {
      expect(e).toBeInstanceOf(RoleGuardError);
      return (e as Error).message;
    },
  );

describe("assertWorkerRole", () => {
  it("passes only on a plain true for the role in effect", async () => {
    expect(await outcome(assertWorkerRole(answers([{ effective: true, either: true }]), 20))).toBe(
      "ok",
    );
    for (const effective of [false, null, undefined, "t", 1])
      expect(await outcome(assertWorkerRole(answers([{ effective, either: true }]), 20))).toBe(
        WORKER_ROLE_REQUIRED,
      );
  });
});

describe("assertNotWorkerRole", () => {
  it("passes only on a plain false for the login and the role in effect", async () => {
    expect(
      await outcome(assertNotWorkerRole(answers([{ effective: false, either: false }]), 20)),
    ).toBe("ok");
    for (const either of [true, null, undefined, "f", 0])
      expect(await outcome(assertNotWorkerRole(answers([{ effective: false, either }]), 20))).toBe(
        WORKER_ROLE_REFUSED,
      );
  });
});

describe("both", () => {
  it("no row, a failed query and a query that never answers are 'could not run', with nothing of the error", async () => {
    const failing: Pool = {
      query: () => Promise.reject(new Error("password authentication failed for user owner")),
    };
    const hanging: Pool = { query: (() => new Promise(() => undefined)) as never };
    for (const pool of [answers([]), failing, hanging]) {
      expect(await outcome(assertWorkerRole(pool, 20))).toBe(ROLE_UNCHECKED);
      expect(await outcome(assertNotWorkerRole(pool, 20))).toBe(ROLE_UNCHECKED);
    }
  });
});
