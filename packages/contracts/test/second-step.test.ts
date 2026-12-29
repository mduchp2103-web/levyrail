// ADR-041 (proposed): the bodies of a customer's second step at sign-in. The routes are `planned`
// and stay out of the OpenAPI document until they are live (ADR-041 §2.3); these are their shapes.
import { describe, expect, it } from "vitest";
import {
  SecondStepCode,
  readSecondStepCode,
  SecondStepCodeRequest,
  SecondStepConfirmRequest,
  SecondStepConfirmResponse,
  SecondStepRecoveryCodesResponse,
  SecondStepSetupRequest,
  SecondStepSetupResponse,
  SecondStepStatus,
  SecondStepTicketResponse,
  SecondStepVerifyRequest,
  SessionResponse,
  TwoStepRequirementRequest,
  TwoStepRequirementResponse,
  VerifyOrSecondStepResponse,
} from "../src/api/index.js";

const TICKET = "A".repeat(42) + "Q"; // 32 bytes, base64url without padding
const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP"; // 160 bits of base 32
const RC = "ABCD-EFGH-2345";
const tenCodes = Array.from(
  { length: 10 },
  (_, i) => `ABCD-EFGH-23${String.fromCharCode(65 + i)}2`,
);
const session = {
  user: { id: "11111111-1111-4111-8111-111111111111", display_name: null, email: "a@example.com" },
  org: { id: "22222222-2222-4222-8222-222222222222", name: "Org A" },
  csrf_token: "c".repeat(32),
  expires_at: "2026-12-29T16:00:00Z",
};

describe("SecondStepCode and readSecondStepCode (ADR-041 §2.4 item 5, §2.5)", () => {
  it.each(["012345", RC, "ABCDEFGH2345", "123 456", "abcd-efgh-2345", "ABCD-EFGH2345", "x"])(
    "the field takes %s as typed (it is counted before it is read)",
    (code) => {
      expect(SecondStepCode.safeParse(code).success).toBe(true);
    },
  );
  it("the field refuses an empty string, a number and more than 32 characters", () => {
    expect(SecondStepCode.safeParse("").success).toBe(false);
    expect(SecondStepCode.safeParse(123456).success).toBe(false);
    expect(SecondStepCode.safeParse("1".repeat(33)).success).toBe(false);
    expect(SecondStepCode.safeParse("1".repeat(32)).success).toBe(true);
  });
  it.each([
    ["012345", "app", "012345", true],
    ["123 456", "app", "123456", true],
    ["123-456", "app", "123456", true],
    [RC, "recovery", "ABCDEFGH2345", true],
    ["abcd efgh 2345", "recovery", "ABCDEFGH2345", true],
    ["ABCD-EFGH2345", "recovery", "ABCDEFGH2345", true],
    ["yvok-ysry-apb4", "recovery", "YVOKYSRYAPB4", true],
    ["ABCD-EFGH-1080", "recovery", "ABCDEFGHIOBO", true],
    ["12345", "app", "12345", false],
    ["1234567", "app", "1234567", false],
    ["١٢٣٤٥٦", "app", "١٢٣٤٥٦", false],
    ["ABCD-EFGH-2349", "app", "ABCDEFGH2349", false],
    ["ABCD-EFGH-234", "app", "ABCDEFGH234", false],
    ["ABCDEFGH23ß", "app", "ABCDEFGH23ß", false],
    ["abcdefgh234ı", "app", "ABCDEFGH234ı", false],
    ["abcdefgh23ﬁ", "app", "ABCDEFGH23ﬁ", false],
    ["\ufeff123456", "app", "\ufeff123456", false],
    ["123\u00a0456", "app", "123\u00a0456", false],
    ["123–456", "app", "123–456", false],
    ["---", "app", "", false],
    ["000000000000", "recovery", "OOOOOOOOOOOO", true],
    ["123456123456", "recovery", "I23456I23456", true],
    ["999999999999", "app", "999999999999", false],
    ["ABCD-EFGH-108", "app", "ABCDEFGH108", false],
  ])("reads %s as %s %s (well formed: %s)", (typed, kind, code, ok) => {
    expect(readSecondStepCode(typed)).toEqual({ kind, code, well_formed: ok });
  });
});

describe("the first step's answer (ADR-041 §2.4 item 3, §2.7)", () => {
  it.each(["required", "setup"] as const)("a ticket with second_step %s", (s) => {
    expect(SecondStepTicketResponse.safeParse({ second_step: s, ticket: TICKET }).success).toBe(
      true,
    );
  });
  it("a ticket is 43 base64url characters", () => {
    expect(
      SecondStepTicketResponse.safeParse({ second_step: "required", ticket: "A".repeat(44) })
        .success,
    ).toBe(false);
    expect(
      SecondStepTicketResponse.safeParse({ second_step: "required", ticket: "A".repeat(42) + "+" })
        .success,
    ).toBe(false);
  });
  it("names no person, org or session", () => {
    expect(
      SecondStepTicketResponse.safeParse({
        second_step: "required",
        ticket: TICKET,
        user: session.user,
      }).success,
    ).toBe(false);
  });
  it("the verify routes answer a session or a ticket, never a mix", () => {
    expect(VerifyOrSecondStepResponse.safeParse(session).success).toBe(true);
    expect(
      VerifyOrSecondStepResponse.safeParse({ second_step: "required", ticket: TICKET }).success,
    ).toBe(true);
    expect(
      VerifyOrSecondStepResponse.safeParse({ ...session, second_step: "required", ticket: TICKET })
        .success,
    ).toBe(false);
  });
});

describe("POST /v1/auth/second-step/verify (ADR-041 §2.4 item 5)", () => {
  it("takes a ticket and a code", () => {
    expect(SecondStepVerifyRequest.safeParse({ ticket: TICKET, code: "123456" }).success).toBe(
      true,
    );
  });
  it("takes any string as the ticket (a bad one is the one 400 invalid_second_step)", () => {
    expect(SecondStepVerifyRequest.safeParse({ ticket: "x", code: RC }).success).toBe(true);
  });
  it("names no person", () => {
    expect(
      SecondStepVerifyRequest.safeParse({
        ticket: TICKET,
        code: "123456",
        person_id: session.user.id,
      }).success,
    ).toBe(false);
  });
});

describe("setup, confirm, recovery codes, status (ADR-041 §2.3)", () => {
  it("setup takes nothing, a code, or a setup ticket, not a code and a ticket", () => {
    expect(SecondStepSetupRequest.safeParse({}).success).toBe(true);
    expect(SecondStepSetupRequest.safeParse({ code: "123456" }).success).toBe(true);
    expect(SecondStepSetupRequest.safeParse({ ticket: TICKET }).success).toBe(true);
    expect(SecondStepSetupRequest.safeParse({ ticket: TICKET, code: "123456" }).success).toBe(
      false,
    );
  });
  it("setup answers the secret and its otpauth address once", () => {
    const url = `otpauth://totp/Levyrail:a%40example.com?secret=${SECRET}&issuer=Levyrail`;
    expect(SecondStepSetupResponse.safeParse({ secret: SECRET, otpauth_url: url }).success).toBe(
      true,
    );
    expect(
      SecondStepSetupResponse.safeParse({ secret: SECRET.slice(1), otpauth_url: url }).success,
    ).toBe(false);
    expect(
      SecondStepSetupResponse.safeParse({ secret: SECRET, otpauth_url: "https://x.test/qr" })
        .success,
    ).toBe(false);
    expect(
      SecondStepSetupResponse.safeParse({
        secret: SECRET,
        otpauth_url: url.replace(SECRET, "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"),
      }).success,
    ).toBe(false);
  });
  it("confirm takes a code as typed; the route refuses a recovery code (readSecondStepCode)", () => {
    expect(SecondStepConfirmRequest.safeParse({ code: "123456" }).success).toBe(true);
    expect(SecondStepConfirmRequest.safeParse({ code: "123456", ticket: TICKET }).success).toBe(
      true,
    );
    expect(readSecondStepCode(RC).kind).toBe("recovery");
  });
  it("confirm answers ten distinct recovery codes and always the new session (§2.7, §2.8)", () => {
    expect(SecondStepConfirmResponse.safeParse({ recovery_codes: tenCodes }).success).toBe(false);
    expect(SecondStepConfirmResponse.safeParse({ recovery_codes: tenCodes, session }).success).toBe(
      true,
    );
    expect(
      SecondStepConfirmResponse.safeParse({ recovery_codes: tenCodes.slice(1), session }).success,
    ).toBe(false);
    expect(
      SecondStepConfirmResponse.safeParse({
        recovery_codes: [...tenCodes.slice(1), tenCodes[0]].map((c, i) =>
          i === 9 ? tenCodes[1] : c,
        ),
        session,
      }).success,
    ).toBe(false);
    expect(
      SecondStepConfirmResponse.safeParse({
        recovery_codes: [...tenCodes.slice(0, 9), "123456"],
        session,
      }).success,
    ).toBe(false);
  });
  it("a new set is ten codes in their display form", () => {
    expect(SecondStepRecoveryCodesResponse.safeParse({ recovery_codes: tenCodes }).success).toBe(
      true,
    );
    expect(
      SecondStepRecoveryCodesResponse.safeParse({
        recovery_codes: tenCodes.map((c) => c.replaceAll("-", "")),
      }).success,
    ).toBe(false);
  });
  it("the status names nothing of a secret", () => {
    expect(SecondStepStatus.safeParse({ enabled: true, recovery_codes_left: 7 }).success).toBe(
      true,
    );
    expect(SecondStepStatus.safeParse({ enabled: false, recovery_codes_left: 0 }).success).toBe(
      true,
    );
    expect(SecondStepStatus.safeParse({ enabled: true, recovery_codes_left: -1 }).success).toBe(
      false,
    );
    expect(SecondStepStatus.safeParse({ enabled: true, recovery_codes_left: 1.5 }).success).toBe(
      false,
    );
    expect(SecondStepStatus.safeParse({ enabled: true, recovery_codes_left: 11 }).success).toBe(
      false,
    );
    expect(
      SecondStepStatus.safeParse({ enabled: true, recovery_codes_left: 7, secret: SECRET }).success,
    ).toBe(false);
  });
});

describe("PUT /v1/account/two-step-requirement (ADR-041 §2.7)", () => {
  it("needs a current code", () => {
    expect(TwoStepRequirementRequest.safeParse({ required: true, code: "123456" }).success).toBe(
      true,
    );
    expect(TwoStepRequirementRequest.safeParse({ required: true }).success).toBe(false);
  });
  it("names no account: the account is the session's", () => {
    expect(
      TwoStepRequirementRequest.safeParse({
        required: true,
        code: "123456",
        org_id: session.org.id,
      }).success,
    ).toBe(false);
  });
  it("answers the setting", () => {
    expect(TwoStepRequirementResponse.safeParse({ required: false }).success).toBe(true);
    expect(TwoStepRequirementResponse.safeParse({}).success).toBe(false);
  });
});

describe("GET /v1/session (ADR-041 §2.8)", () => {
  const base = {
    user: session.user,
    org: session.org,
    expires_at: session.expires_at,
    locked: false,
  };
  it("may say whether the session passed a second step, and nothing else of it", () => {
    expect(SessionResponse.safeParse({ ...base, second_step: true }).success).toBe(true);
    expect(SessionResponse.safeParse(base).success).toBe(true);
    expect(
      SessionResponse.safeParse({ ...base, second_step: true, second_step_via: "app" }).success,
    ).toBe(false);
  });
});

describe("the review's gaps (fable, 29/12)", () => {
  it("a recovery code with one dash only reads as the same code (ADR §2.4 item 5)", () => {
    expect(readSecondStepCode("ABCD-EFGH2345").kind).toBe("recovery");
  });
  it("disable and a new set take one current code, and nothing else", () => {
    expect(SecondStepCodeRequest.safeParse({ code: "123456" }).success).toBe(true);
    expect(SecondStepCodeRequest.safeParse({ code: RC }).success).toBe(true);
    expect(SecondStepCodeRequest.safeParse({}).success).toBe(false);
    expect(SecondStepCodeRequest.safeParse({ code: "123456", ticket: TICKET }).success).toBe(false);
  });
  it("a ticket answer needs a known second_step and a 43-character ticket", () => {
    expect(
      SecondStepTicketResponse.safeParse({ second_step: "done", ticket: TICKET }).success,
    ).toBe(false);
    expect(SecondStepTicketResponse.safeParse({ second_step: "required" }).success).toBe(false);
    expect(
      SecondStepTicketResponse.safeParse({ second_step: "required", ticket: "A".repeat(42) })
        .success,
    ).toBe(false);
  });
  it("a request ticket is at most 256 characters", () => {
    expect(
      SecondStepVerifyRequest.safeParse({ ticket: "x".repeat(257), code: "123456" }).success,
    ).toBe(false);
  });
  it("the session's second_step is a boolean, not the ticket answer's word", () => {
    const base = {
      user: session.user,
      org: session.org,
      expires_at: session.expires_at,
      locked: false,
    };
    expect(SessionResponse.safeParse({ ...base, second_step: "required" }).success).toBe(false);
  });
  it("confirm's request and answer are closed", () => {
    expect(SecondStepConfirmRequest.safeParse({ code: "123456", extra: 1 }).success).toBe(false);
    expect(
      SecondStepConfirmResponse.safeParse({ recovery_codes: tenCodes, session, extra: 1 }).success,
    ).toBe(false);
  });
  it("an otpauth address with no query, or two secrets, is refused", () => {
    expect(
      SecondStepSetupResponse.safeParse({ secret: SECRET, otpauth_url: "otpauth://totp/Levyrail" })
        .success,
    ).toBe(false);
    const two = `otpauth://totp/L?secret=${SECRET}&secret=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`;
    expect(SecondStepSetupResponse.safeParse({ secret: SECRET, otpauth_url: two }).success).toBe(
      false,
    );
  });
});

describe("C7's attack (claude/c7-two-step-contract-attack, C7-A1): the app makes the codes §2.2 takes", () => {
  const url = (q: string) =>
    `otpauth://totp/Levyrail:p%40example.com?secret=${SECRET}&issuer=Levyrail${q}`;
  it.each([
    "&digits=8",
    "&period=60",
    "&algorithm=SHA256",
    "&digits=6&digits=8",
    "&Digits=8",
    "&ALGORITHM=SHA256",
    "&SECRET=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    "&digits=6#x",
    "&algorithm=sha1",
  ])("refuses %s", (q) => {
    expect(SecondStepSetupResponse.safeParse({ secret: SECRET, otpauth_url: url(q) }).success).toBe(
      false,
    );
  });
  it("takes the defaults said out loud", () => {
    const q = "&algorithm=SHA1&digits=6&period=30";
    expect(SecondStepSetupResponse.safeParse({ secret: SECRET, otpauth_url: url(q) }).success).toBe(
      true,
    );
  });
});
