// ADR-041 §2.2, §2.3, §2.5, §3: the pure parts of a customer's second step. Base 32 (RFC 4648 §10), the
// otpauth address, the recovery codes and the seal, which is bound to one person and one purpose.
import { randomUUID } from "node:crypto";
import { SecondStepSetupResponse, readSecondStepCode } from "@levyrail/contracts/api";
import { expect, it } from "vitest";
import {
  newRecoveryCodes,
  newTotpSecret,
  otpauthUrl,
  secondStepIssuer,
  shownRecoveryCode,
} from "../src/auth/second-step/codes.js";
import { openSecondStep, sealSecondStep } from "../src/auth/second-step/seal.js";
import { base32Decode, base32Encode } from "../src/auth/totp.js";

const KEY = { id: "k1", key: Buffer.alloc(32, 7) };

it("encodes base 32 as RFC 4648 §10, without padding, and decodes what it encodes", () => {
  for (const [plain, encoded] of [
    ["", ""],
    ["f", "MY"],
    ["fo", "MZXQ"],
    ["foo", "MZXW6"],
    ["foob", "MZXW6YQ"],
    ["fooba", "MZXW6YTB"],
    ["foobar", "MZXW6YTBOI"],
  ] as const)
    expect(base32Encode(Buffer.from(plain))).toBe(encoded);
  const bytes = Uint8Array.from({ length: 20 }, (_, i) => (i * 37 + 200) & 0xff);
  expect(base32Decode(base32Encode(bytes))).toEqual(bytes);
});

it("makes a secret and an address of the contract, named after the environment and no person", () => {
  expect(secondStepIssuer("production")).toBe("Levyrail");
  expect(secondStepIssuer("staging")).toBe("Levyrail (staging)");
  const secret = newTotpSecret();
  expect(base32Decode(secret)).toHaveLength(20);
  const url = otpauthUrl(secondStepIssuer("staging"), secret);
  expect(SecondStepSetupResponse.safeParse({ secret, otpauth_url: url }).success).toBe(true);
  expect(decodeURIComponent(url)).toContain("otpauth://totp/Levyrail (staging)?");
  expect(url).not.toContain("@");
});

it("makes ten distinct recovery codes, read back as shown", () => {
  const codes = newRecoveryCodes();
  expect(new Set(codes).size).toBe(10);
  for (const code of codes)
    expect(readSecondStepCode(shownRecoveryCode(code).toLowerCase())).toEqual({
      kind: "recovery",
      code,
      well_formed: true,
    });
});

it("opens a sealed value only for its person, purpose, number and key, unchanged", () => {
  const [a, b] = [randomUUID(), randomUUID()];
  const bytes = sealSecondStep(KEY, a, { recoveryN: 3 }, "ABCDEFGHIJKL");
  const open = (person: string, as: Parameters<typeof openSecondStep>[2], x = bytes, k = KEY) =>
    openSecondStep(k, person, as, { bytes: x, keyId: "k1" });
  expect(bytes.includes("ABCDEFGHIJKL")).toBe(false);
  expect(open(a, { recoveryN: 3 })).toBe("ABCDEFGHIJKL");
  expect(open(b, { recoveryN: 3 })).toBeNull();
  expect(open(a, { recoveryN: 4 })).toBeNull();
  expect(open(a, { secret: true })).toBeNull();
  expect(open(a, { recoveryN: 3 }, bytes, { id: "k1", key: Buffer.alloc(32, 8) })).toBeNull();
  expect(open(a, { recoveryN: 3 }, bytes, { id: "k2", key: KEY.key })).toBeNull();
  const changed = Buffer.from(bytes);
  changed[15] = (changed[15] ?? 0) ^ 1;
  expect(open(a, { recoveryN: 3 }, changed)).toBeNull();
  expect(open(a, { recoveryN: 3 }, Buffer.alloc(5))).toBeNull();
});
