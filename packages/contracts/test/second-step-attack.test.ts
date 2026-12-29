// C7's attack on the second-step contract (ADR-041 #2853, coordinator 8178195422 item 4), against
// C3's branch. Each case states what ADR-041 says and what the contract lets through today. A case
// that is green documents a hole: when C3 closes it, flip the expectation in the same words.
import { describe, expect, it } from "vitest";
import {
  SecondStepCode,
  SecondStepSetupRequest,
  SecondStepSetupResponse,
  SecondStepVerifyRequest,
  TwoStepRequirementRequest,
} from "../src/api/second-step.js";

const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const url = (q: string) =>
  `otpauth://totp/Levyrail:p%40example.com?secret=${SECRET}&issuer=Levyrail${q}`;

describe("C7-A1: the otpauth address may promise a code the server never accepts (§2.2)", () => {
  it("digits=8, period=60 or algorithm=SHA256 pass the contract today", () => {
    for (const q of ["&digits=8", "&period=60", "&algorithm=SHA256"])
      expect(
        SecondStepSetupResponse.safeParse({ secret: SECRET, otpauth_url: url(q) }).success,
      ).toBe(true);
  });
  it("a second secret= parameter passes: the app may read another secret than the page shows", () => {
    // URLSearchParams.get returns the first; some apps read the last.
    const two = `${url("")}&secret=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`;
    expect(SecondStepSetupResponse.safeParse({ secret: SECRET, otpauth_url: two }).success).toBe(
      true,
    );
  });
  it("otpauth://hotp/ is refused (only totp)", () => {
    const hotp = url("").replace("otpauth://totp/", "otpauth://hotp/");
    expect(SecondStepSetupResponse.safeParse({ secret: SECRET, otpauth_url: hotp }).success).toBe(
      false,
    );
  });
});

describe("C7-A2: a ticket has no upper bound (§2.4.3: 32 bytes)", () => {
  it("a one-megabyte ticket passes the request schema of verify and of setup", () => {
    const big = "a".repeat(1_000_000);
    expect(SecondStepVerifyRequest.safeParse({ ticket: big, code: "123456" }).success).toBe(true);
    expect(SecondStepSetupRequest.safeParse({ ticket: big }).success).toBe(true);
  });
});

describe("C7-A3: how a person types a recovery code (§2.5)", () => {
  it("lower case, or groups split by a space, are a 400 validation_failed, not a code", () => {
    for (const typed of ["abcd-efgh-2345", "ABCD EFGH 2345", " ABCDEFGH2345"])
      expect(SecondStepCode.safeParse(typed).success).toBe(false);
  });
  it("one dash and not the other is taken: two typed forms of one code must give one HMAC", () => {
    for (const typed of ["ABCD-EFGH2345", "ABCDEFGH-2345", "ABCDEFGH2345", "ABCD-EFGH-2345"])
      expect(SecondStepCode.safeParse(typed).success).toBe(true);
  });
});

describe("C7-A4: a recovery code can set the account's requirement (§2.7)", () => {
  it("TwoStepRequirementRequest takes a recovery code as 'a current code'", () => {
    expect(
      TwoStepRequirementRequest.safeParse({ required: false, code: "ABCD-EFGH-2345" }).success,
    ).toBe(true);
  });
});
