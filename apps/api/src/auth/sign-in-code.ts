// The six-digit sign-in code (ADR-005b §2.1): its generation, its stored form and its e-mail. Only
// the pure parts live here; the routes that use them are `sign-in-code-verify.ts` and `magic-link.ts`.
import { createHmac, hkdfSync, randomInt } from "node:crypto";
import type { EmailMessage } from "./email-sender.js";
import { normalizeEmail } from "./identity.js";

/** The HKDF label of the code key: one key for this purpose, derived from the session secret (§2.1). */
export const SIGN_IN_CODE_LABEL = "signin-code-v1";

const CODE = /^\d{6}$/;
/** Exactly six decimal digits, nothing else (the verify route's `400 validation_failed` otherwise). */
export const isSignInCode = (x: unknown): x is string => typeof x === "string" && CODE.test(x);

/** Six digits from the CSPRNG, uniform (`randomInt` rejects the biased range), leading zeros kept. */
export const newSignInCode = (): string => String(randomInt(0, 1_000_000)).padStart(6, "0");

/** The key of the stored form: HKDF-SHA256 over the session secret with the label above, 32 bytes. */
export function signInCodeKey(sessionSecret: string): Buffer {
  if (Buffer.byteLength(sessionSecret, "utf8") < 32)
    throw new RangeError("the secret is too short");
  return Buffer.from(
    hkdfSync("sha256", Buffer.from(sessionSecret, "utf8"), Buffer.alloc(0), SIGN_IN_CODE_LABEL, 32),
  );
}

/**
 * What is stored for a code, never the digits (§2.1): `HMAC-SHA256(key, address ‖ 0x00 ‖ code)`,
 * with the normalised address. The 0x00 separator keeps ("a@b", "123456") and ("a@b1", "23456") apart.
 */
export function signInCodeHmac(sessionSecret: string, email: string, code: string): Buffer {
  if (!isSignInCode(code)) throw new RangeError("a sign-in code is six digits");
  // One spelling per person: the request route and the verify route both pass the normalised
  // address, and a caller that does not is refused rather than hashed to a form that never matches.
  if (normalizeEmail(email) !== email) throw new RangeError("the address must be normalised");
  return createHmac("sha256", signInCodeKey(sessionSecret))
    .update(email, "utf8")
    .update(Uint8Array.of(0))
    .update(code, "utf8")
    .digest();
}

/** The sign-in e-mail with the link and, under it, the code (§2.1); the text is the same for a new and a known address. */
export function signInMessageWithCode(
  to: string,
  appOrigin: string,
  token: string,
  code: string,
): EmailMessage {
  if (!isSignInCode(code)) throw new RangeError("a sign-in code is six digits");
  // The token is in the fragment: it never reaches a server log, a proxy or a Referer.
  const link = `${appOrigin}/auth/callback#token=${token}`;
  return {
    to,
    subject: "Your Levyrail sign-in link",
    text: `Open this link to sign in to Levyrail. It works once and expires in 15 minutes.\n\n${link}\n\nOr type this code on the sign-in page: ${code}\nDo not give it to anyone. Levyrail never asks you for it.\n\nIf you did not ask for it, ignore this message.`,
  };
}
