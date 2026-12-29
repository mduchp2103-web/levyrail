// ADR-034 §3.2, "The client's address": the stored form of the code. Recomputed here with the node
// primitives alone, so that a change of the label, the data or the spelling of the org fails (C13's
// condition 1, levyrail-ops #5 8078226361).
import { createHmac, hkdfSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signInCodeHmac } from "../src/auth/sign-in-code.js";
import {
  CONFIRMATION_CODE_LABEL,
  confirmationCodeHmac,
  confirmationCodeKey,
  confirmationCodeMessage,
  isConfirmationCode,
  newConfirmationCode,
} from "../src/confirmation-email/code.js";

const SECRET = "s".repeat(40);
const ORG_A = "3f2b8c1e-5a47-4d6e-9b0a-1c2d3e4f5a6b";
const ORG_B = "7a9d0e2f-1b3c-4e5f-8a6b-7c8d9e0f1a2b";

describe("the code of a client's confirmation address", () => {
  it("is HMAC-SHA-256 of the lower-case org UUID text, 0x00 and the digits, under an HKDF key of its own", () => {
    const key = Buffer.from(
      hkdfSync("sha256", Buffer.from(SECRET), Buffer.alloc(0), "confirmation-email-code-v1", 32),
    );
    const expected = createHmac("sha256", key)
      .update(Buffer.concat([Buffer.from(ORG_A, "utf8"), Buffer.of(0), Buffer.from("012345")]))
      .digest("hex");
    expect(confirmationCodeHmac(SECRET, ORG_A, "012345")).toBe(expected);
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
    expect(CONFIRMATION_CODE_LABEL).toBe("confirmation-email-code-v1");
    expect(confirmationCodeKey(SECRET)).toEqual(key);
  });

  it("is bound to the org, the digits and the key, and is not the sign-in code's MAC", () => {
    const base = confirmationCodeHmac(SECRET, ORG_A, "123456");
    expect(confirmationCodeHmac(SECRET, ORG_B, "123456")).not.toBe(base);
    expect(confirmationCodeHmac(SECRET, ORG_A, "123457")).not.toBe(base);
    expect(confirmationCodeHmac("t".repeat(40), ORG_A, "123456")).not.toBe(base);
    // a MAC of the sign-in code (ADR-005b), whatever it is over, never stands for this one
    expect(signInCodeHmac(SECRET, "a@example.test", "123456").toString("hex")).not.toBe(base);
  });

  it("refuses what is not a code or not a lower-case org, and never keys with a short secret", () => {
    expect(() => confirmationCodeHmac(SECRET, ORG_A, "12345")).toThrow();
    expect(() => confirmationCodeHmac(SECRET, ORG_A, "1234567")).toThrow();
    expect(() => confirmationCodeHmac(SECRET, ORG_A, "12345a")).toThrow();
    expect(() => confirmationCodeHmac(SECRET, ORG_A.toUpperCase(), "123456")).toThrow();
    expect(() => confirmationCodeHmac("short", ORG_A, "123456")).toThrow();
  });

  it("draws six digits, leading zeros kept", () => {
    for (let i = 0; i < 200; i++) expect(isConfirmationCode(newConfirmationCode())).toBe(true);
  });

  it("the mail holds the code and names no org, agency, person or link", () => {
    const m = confirmationCodeMessage("client@example.test", "004217");
    expect(m.to).toBe("client@example.test");
    expect(m.text).toContain("004217");
    expect(m.text).not.toMatch(/https?:|#|[0-9a-f]{8}-[0-9a-f]{4}/i);
    expect(m.subject).not.toContain("004217");
  });
});
