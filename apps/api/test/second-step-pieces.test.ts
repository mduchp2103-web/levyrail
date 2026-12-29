// [C7] Real tests of the pure pieces under C2's second-step routes (ADR-041 §2.2, §2.3, §2.5, §3):
// the seal, the codes the routes show, and the code window on the database's step. Two persons in
// every seal case (rule 16). The routes themselves need a session and the 0206 tables: January.
import { randomBytes } from "node:crypto";
import { SecondStepSetupResponse, readSecondStepCode } from "@levyrail/contracts/api";
import { describe, expect, it } from "vitest";
import {
  newRecoveryCodes,
  newTotpSecret,
  otpauthUrl,
  secondStepIssuer,
  shownRecoveryCode,
} from "../src/auth/second-step/codes.js";
import { openSecondStep, sealSecondStep } from "../src/auth/second-step/seal.js";
import { STEP_SECONDS, base32Decode, matchingStep, totpCode } from "../src/auth/totp.js";

const KEY = { id: "k1", key: randomBytes(32) };
const OTHER_KEY_SAME_ID = { id: "k1", key: randomBytes(32) };
const PERSON_A = "0b9f4a4e-6a55-4a0f-9a63-1c1a5f1e0a01";
const PERSON_B = "5d0c2f7e-2b1d-4f5e-8c7a-9e3b6a4d2c02";

describe("the seal binds a value to one person, one purpose and one key (§3)", () => {
  for (const [me, other] of [
    [PERSON_A, PERSON_B],
    [PERSON_B, PERSON_A],
  ] as const) {
    it(`a secret of ${me.slice(0, 4)} opens for that person only`, () => {
      const bytes = sealSecondStep(KEY, me, { secret: true }, "JBSWY3DPEHPK3PXP");
      const sealed = { bytes, keyId: KEY.id };
      expect(openSecondStep(KEY, me, { secret: true }, sealed)).toBe("JBSWY3DPEHPK3PXP");
      expect(openSecondStep(KEY, other, { secret: true }, sealed)).toBeNull();
      // The person id is read case-blind: the same person in upper case still opens.
      expect(openSecondStep(KEY, me.toUpperCase(), { secret: true }, sealed)).toBe(
        "JBSWY3DPEHPK3PXP",
      );
    });
  }

  it("a recovery code opens only under its own number and never as the secret", () => {
    const bytes = sealSecondStep(KEY, PERSON_A, { recoveryN: 3 }, "ABCDEFGH2345");
    const sealed = { bytes, keyId: KEY.id };
    expect(openSecondStep(KEY, PERSON_A, { recoveryN: 3 }, sealed)).toBe("ABCDEFGH2345");
    expect(openSecondStep(KEY, PERSON_A, { recoveryN: 4 }, sealed)).toBeNull();
    expect(openSecondStep(KEY, PERSON_A, { secret: true }, sealed)).toBeNull();
    expect(openSecondStep(KEY, PERSON_B, { recoveryN: 3 }, sealed)).toBeNull();
  });

  it("another key id, another key under the same id, or one changed byte: null, never a throw", () => {
    const bytes = sealSecondStep(KEY, PERSON_A, { secret: true }, "JBSWY3DPEHPK3PXP");
    expect(openSecondStep(KEY, PERSON_A, { secret: true }, { bytes, keyId: "k2" })).toBeNull();
    expect(
      openSecondStep(OTHER_KEY_SAME_ID, PERSON_A, { secret: true }, { bytes, keyId: "k1" }),
    ).toBeNull();
    for (const i of [0, 12, bytes.length - 1]) {
      const bad = Buffer.from(bytes);
      bad[i] = (bad[i] ?? 0) ^ 1;
      expect(
        openSecondStep(KEY, PERSON_A, { secret: true }, { bytes: bad, keyId: "k1" }),
      ).toBeNull();
    }
    for (const short of [Buffer.alloc(0), bytes.subarray(0, 28)])
      expect(
        openSecondStep(KEY, PERSON_A, { secret: true }, { bytes: short, keyId: "k1" }),
      ).toBeNull();
  });

  it("two seals of one value differ (a fresh nonce each time)", () => {
    const a = sealSecondStep(KEY, PERSON_A, { secret: true }, "JBSWY3DPEHPK3PXP");
    const b = sealSecondStep(KEY, PERSON_A, { secret: true }, "JBSWY3DPEHPK3PXP");
    expect(a.equals(b)).toBe(false);
  });
});

describe("what setup and confirm show (§2.3, §2.5)", () => {
  it("a new secret is 160 bits in 32 base-32 characters, and its address passes the contract", () => {
    for (let i = 0; i < 50; i++) {
      const secret = newTotpSecret();
      expect(secret).toMatch(/^[A-Z2-7]{32}$/);
      expect(base32Decode(secret)?.length).toBe(20);
      for (const env of ["production", "staging", undefined] as const) {
        const otpauth_url = otpauthUrl(secondStepIssuer(env), secret);
        expect(SecondStepSetupResponse.safeParse({ secret, otpauth_url }).success).toBe(true);
      }
    }
  });

  it("the address names no person: only the issuer, plain on production", () => {
    expect(secondStepIssuer("production")).toBe("Levyrail");
    expect(secondStepIssuer("staging")).toBe("Levyrail (staging)");
    const url = new URL(otpauthUrl("Levyrail", "JBSWY3DPEHPK3PXP"));
    expect(decodeURIComponent(url.pathname)).toBe("/Levyrail");
    expect(url.searchParams.getAll("secret")).toEqual(["JBSWY3DPEHPK3PXP"]);
  });

  it("ten distinct recovery codes of 12 base-32 characters; each, as shown and as typed, reads back as itself", () => {
    for (let i = 0; i < 50; i++) {
      const codes = newRecoveryCodes();
      expect(codes).toHaveLength(10);
      expect(new Set(codes).size).toBe(10);
      for (const code of codes) {
        expect(code).toMatch(/^[A-Z2-7]{12}$/);
        const shown = shownRecoveryCode(code);
        expect(shown).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
        for (const typed of [shown, shown.toLowerCase(), shown.replace(/-/g, " "), code]) {
          const read = readSecondStepCode(typed);
          expect(read).toEqual({ kind: "recovery", code, well_formed: true });
        }
      }
    }
  });
});

describe("the app code is matched on the database's step, one step either way (§2.4 point 10)", () => {
  const secret = Uint8Array.from(randomBytes(20));
  const dbStep = 60_000_000;
  const at = (step: number) => step * STEP_SECONDS * 1000;

  it("the previous, current and next step match and name their step", () => {
    for (const d of [-1, 0, 1])
      expect(matchingStep(secret, totpCode(secret, dbStep + d), at(dbStep))).toBe(dbStep + d);
  });

  it("two steps away, a code of another secret, or anything but six digits: null", () => {
    expect(matchingStep(secret, totpCode(secret, dbStep - 2), at(dbStep))).toBeNull();
    expect(matchingStep(secret, totpCode(secret, dbStep + 2), at(dbStep))).toBeNull();
    const other = Uint8Array.from(randomBytes(20));
    const theirs = totpCode(other, dbStep);
    if (
      theirs !== totpCode(secret, dbStep - 1) &&
      theirs !== totpCode(secret, dbStep) &&
      theirs !== totpCode(secret, dbStep + 1)
    )
      expect(matchingStep(secret, theirs, at(dbStep))).toBeNull();
    const code = totpCode(secret, dbStep);
    for (const bad of [` ${code}`, `${code}0`, code.slice(1), "12345a", ""])
      expect(matchingStep(secret, bad, at(dbStep))).toBeNull();
  });
});
