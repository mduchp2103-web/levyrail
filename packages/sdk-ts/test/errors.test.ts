// The errors of the SDK (docs/api-spec-v1.md §1.7, §1.8): what a caller may branch on, and what is
// never in them.
import { describe, expect, it } from "vitest";
import { LevyrailError, LevyrailNetworkError } from "../src/index.js";

describe("LevyrailError", () => {
  it("carries the code and status, and what the problem said, as fields, not in the message", () => {
    const e = new LevyrailError({
      status: 409,
      code: "approval_invalidated",
      retryable: false,
      title: "t",
      detail: "d with a secret-looking lr_test_x",
      remediation: "r",
      errors: [{ path: "/a", message: "m" }],
      retryAfterSeconds: 3,
      attempts: 2,
      outcomeUnknown: true,
      idempotencyKey: "k-1",
    });
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe("LevyrailError");
    expect(e.message).toBe("approval_invalidated (409)");
    expect([e.title, e.detail, e.remediation, e.retryAfterSeconds, e.attempts]).toEqual([
      "t",
      "d with a secret-looking lr_test_x",
      "r",
      3,
      2,
    ]);
    expect([e.outcomeUnknown, e.idempotencyKey, e.errors]).toEqual([
      true,
      "k-1",
      [{ path: "/a", message: "m" }],
    ]);
  });

  it("leaves out what was not given, and is not an unknown outcome unless said so", () => {
    const e = new LevyrailError({ status: 500, code: "unknown", retryable: false, attempts: 1 });
    expect(e.outcomeUnknown).toBe(false);
    for (const k of [
      "title",
      "detail",
      "remediation",
      "errors",
      "retryAfterSeconds",
      "idempotencyKey",
    ])
      expect((e as unknown as Record<string, unknown>)[k], k).toBeUndefined();
  });
});

describe("LevyrailNetworkError", () => {
  it("says a timeout from a connection that failed, and hands the key back", () => {
    const a = new LevyrailNetworkError({
      timedOut: true,
      outcomeUnknown: true,
      attempts: 3,
      idempotencyKey: "k-1",
    });
    expect([a.name, a.message, a.timedOut, a.outcomeUnknown, a.attempts, a.idempotencyKey]).toEqual(
      ["LevyrailNetworkError", "the request timed out", true, true, 3, "k-1"],
    );
    const b = new LevyrailNetworkError({ timedOut: false, outcomeUnknown: false, attempts: 1 });
    expect(b.message).toBe("the request could not be sent");
    expect(b.idempotencyKey).toBeUndefined();
  });
});
