// ADR-005b §2.2: the body of `POST /v1/auth/sign-in-code/verify` is closed, its e-mail is the magic
// link's (checked here, put in its normal form by the route), and its code is exactly six ASCII digits.
import { describe, expect, it } from "vitest";
import { SignInCodeVerifyRequest } from "../src/api/index.js";

describe("SignInCodeVerifyRequest (ADR-005b §2.2)", () => {
  it("takes an e-mail and six digits, as sent", () => {
    const r = SignInCodeVerifyRequest.safeParse({ email: " Ann@Example.com ", code: "012345" });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data).toEqual({ email: " Ann@Example.com ", code: "012345" });
  });

  it.each([
    ["five digits", "12345"],
    ["seven digits", "1234567"],
    ["a letter", "12345a"],
    ["a space", "123 45"],
    ["spaces around", " 123456"],
    ["non-ASCII digits", "١٢٣٤٥٦"],
    ["empty", ""],
  ])("refuses a code with %s", (_why, code) => {
    expect(SignInCodeVerifyRequest.safeParse({ email: "a@example.com", code }).success).toBe(false);
  });

  it("refuses a number for the code", () => {
    expect(
      SignInCodeVerifyRequest.safeParse({ email: "a@example.com", code: 123456 }).success,
    ).toBe(false);
  });

  it("refuses an unknown field, a missing field and a bad e-mail", () => {
    const ok = { email: "a@example.com", code: "123456" };
    expect(SignInCodeVerifyRequest.safeParse({ ...ok, token: "x" }).success).toBe(false);
    expect(SignInCodeVerifyRequest.safeParse({ email: ok.email }).success).toBe(false);
    expect(SignInCodeVerifyRequest.safeParse({ code: ok.code }).success).toBe(false);
    expect(SignInCodeVerifyRequest.safeParse({ ...ok, email: "not-an-address" }).success).toBe(
      false,
    );
  });
});
