// ADR-005b §2.1, the pure parts: the code, its stored form and its e-mail. No database. The code is
// never in a subject or a log line; the stored form never holds the digits; two addresses and two
// secrets never share a stored form.
import { expect, it } from "vitest";
import {
  SIGN_IN_CODE_LABEL,
  isSignInCode,
  newSignInCode,
  signInCodeHmac,
  signInCodeKey,
  signInMessageWithCode,
} from "../../src/auth/sign-in-code.js";
import { newToken, normalizeEmail } from "../../src/auth/identity.js";

const SECRET_A = "a".repeat(40);
const SECRET_B = "b".repeat(40);

it("a code is six digits, from every draw, with leading zeros kept", () => {
  const seen = new Set<string>();
  let zeroLead = 0;
  for (let i = 0; i < 20_000; i++) {
    const code = newSignInCode();
    expect(code).toMatch(/^\d{6}$/);
    seen.add(code);
    if (code.startsWith("0")) zeroLead++;
  }
  // About 10 % start with 0 (uniform over a million values); a modulo bug or a missing pad shows here.
  expect(zeroLead).toBeGreaterThan(1_500);
  expect(zeroLead).toBeLessThan(2_500);
  expect(seen.size).toBeGreaterThan(19_000);
});

it("only six digits are a code", () => {
  for (const ok of ["000000", "123456", "999999"]) expect(isSignInCode(ok)).toBe(true);
  for (const bad of [
    "12345",
    "1234567",
    "12345a",
    " 123456",
    "123 456",
    "",
    "١٢٣٤٥٦",
    123456,
    null,
  ])
    expect(isSignInCode(bad)).toBe(false);
});

it("the stored form is keyed by the label, differs by address, code and secret, and holds no digits", () => {
  const h = (secret: string, email: string, code: string) =>
    signInCodeHmac(secret, email, code).toString("hex");
  const base = h(SECRET_A, "a@example.com", "123456");
  expect(base).toBe(h(SECRET_A, "a@example.com", "123456"));
  expect(base).toHaveLength(64);
  expect(
    new Set([
      base,
      h(SECRET_A, "b@example.com", "123456"),
      h(SECRET_A, "a@example.com", "123457"),
      h(SECRET_B, "a@example.com", "123456"),
    ]).size,
  ).toBe(4);
  // The separator: the address and the code cannot slide into each other.
  expect(h(SECRET_A, "a@b", "123456")).not.toBe(h(SECRET_A, "a@b1", "23456".padStart(6, "0")));
  expect(base).not.toContain("123456");
  // The label is part of the key: another label would give another key.
  expect(SIGN_IN_CODE_LABEL).toBe("signin-code-v1");
  expect(signInCodeKey(SECRET_A)).toHaveLength(32);
  expect(signInCodeKey(SECRET_A).equals(signInCodeKey(SECRET_B))).toBe(false);
});

it("an address that is not in its normalised form is refused, so two spellings can never give two stored forms", () => {
  const ok = signInCodeHmac(SECRET_A, "a@example.com", "123456").toString("hex");
  expect(ok).toHaveLength(64);
  for (const spelling of [" a@example.com ", "A@Example.com", "a@example.com\n", "", "no-at-sign"])
    expect(() => signInCodeHmac(SECRET_A, spelling, "123456")).toThrow(RangeError);
  // The route normalises first, so the same person's two spellings meet in one stored form.
  expect(
    signInCodeHmac(SECRET_A, normalizeEmail("  A@Example.com ") ?? "", "123456").toString("hex"),
  ).toBe(ok);
});

it("a short secret and a malformed code are refused before anything is computed", () => {
  expect(() => signInCodeKey("short")).toThrow(RangeError);
  expect(() => signInCodeHmac(SECRET_A, "a@example.com", "12345")).toThrow(RangeError);
  expect(() =>
    signInMessageWithCode("a@example.com", "https://app.example", newToken(), "abc"),
  ).toThrow(RangeError);
});

it("the e-mail carries the link, then the code and its warning; the subject has neither", () => {
  const token = newToken();
  const m = signInMessageWithCode("a@example.com", "https://app.example", token, "042917");
  expect(m.to).toBe("a@example.com");
  expect(m.subject).toBe("Your Levyrail sign-in link");
  expect(m.subject).not.toContain("042917");
  const link = `https://app.example/auth/callback#token=${token}`;
  expect(m.text).toContain(link);
  expect(m.text.indexOf(link)).toBeLessThan(m.text.indexOf("042917"));
  expect(m.text).toContain("Or type this code on the sign-in page: 042917");
  expect(m.text).toContain("Do not give it to anyone. Levyrail never asks you for it.");
  expect(m.text.match(/042917/g)).toHaveLength(1);
});
