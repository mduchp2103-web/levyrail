import { describe, expect, it } from "vitest";
import { parseAgentIdempotencyKey } from "../src/index.js";

// ADR-020 §2.1, api-spec §1.6: an agent key's Idempotency-Key must not start with `user:`.
describe("parseAgentIdempotencyKey", () => {
  it("refuses a key that starts with user: as validation_failed on the header", () => {
    for (const raw of ['"user:"', '"user:x"', '"user:0190a7c2-1111-7000-8000-000000000001:k"'])
      expect(parseAgentIdempotencyKey(raw), raw).toMatchObject({
        ok: false,
        problem: {
          code: "validation_failed",
          status: 400,
          errors: [{ path: "header.Idempotency-Key" }],
        },
      });
  });
  it("accepts any other key, the match being exact and case-sensitive", () => {
    for (const key of ["User:x", "xuser:x", "user-x", "user", "k-user:x"])
      expect(parseAgentIdempotencyKey(`"${key}"`)).toEqual({ ok: true, key });
  });
  it("keeps every answer of parseIdempotencyKey for a key that is missing or malformed", () => {
    expect(parseAgentIdempotencyKey(undefined)).toMatchObject({
      ok: false,
      problem: { code: "idempotency_key_missing" },
    });
    expect(parseAgentIdempotencyKey("user:x")).toMatchObject({
      ok: false,
      problem: { code: "validation_failed" },
    });
  });
});
