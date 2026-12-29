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
  it("digits=8, period=60 or algorithm=SHA256 are refused (closed at 7149c2f1)", () => {
    for (const q of ["&digits=8", "&period=60", "&algorithm=SHA256"])
      expect(
        SecondStepSetupResponse.safeParse({ secret: SECRET, otpauth_url: url(q) }).success,
      ).toBe(false);
  });
  it("a second secret= parameter is refused (closed at 7149c2f1)", () => {
    // URLSearchParams.get returns the first; some apps read the last.
    const two = `${url("")}&secret=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`;
    expect(SecondStepSetupResponse.safeParse({ secret: SECRET, otpauth_url: two }).success).toBe(
      false,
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
  it("a one-megabyte ticket is refused by verify and setup (closed at 7149c2f1)", () => {
    const big = "a".repeat(1_000_000);
    expect(SecondStepVerifyRequest.safeParse({ ticket: big, code: "123456" }).success).toBe(false);
    expect(SecondStepSetupRequest.safeParse({ ticket: big }).success).toBe(false);
  });
});

describe("C7-A3: how a person types a recovery code (§2.5)", () => {
  it("OPEN (ADR-041 0f3c8fcc §2.4.5 wants these normalised): lower case and spaces are refused today", () => {
    for (const typed of ["abcd-efgh-2345", "ABCD EFGH 2345", " ABCDEFGH2345"])
      expect(SecondStepCode.safeParse(typed).success).toBe(false);
  });
  it("both dashes or none are taken; one dash alone is refused (closed at 7149c2f1)", () => {
    for (const typed of ["ABCDEFGH2345", "ABCD-EFGH-2345"])
      expect(SecondStepCode.safeParse(typed).success).toBe(true);
    for (const typed of ["ABCD-EFGH2345", "ABCDEFGH-2345"])
      expect(SecondStepCode.safeParse(typed).success).toBe(false);
  });
});

describe("C7-A4: a recovery code can set the account's requirement (§2.7)", () => {
  it("TwoStepRequirementRequest takes a recovery code as 'a current code'", () => {
    expect(
      TwoStepRequirementRequest.safeParse({ required: false, code: "ABCD-EFGH-2345" }).success,
    ).toBe(true);
  });
});
