// The code that checks a client org's confirmation address (ADR-034 §3.2, "The client's address").
// Only the pure parts live here: the key, the stored form and the mail. The routes are
// `routes/confirmation-email.ts`.
//
// Six digits from the CSPRNG, e-mailed to the address and stored only as an HMAC, valid 30
// minutes with 5 attempts (the database function counts them). The key is HKDF-SHA-256 over
// `LEVYRAIL_SESSION_SECRET` with a label of its own, beside ADR-005b's sign-in code (`signin-code-v1`),
// so a MAC of one can never stand for the other, and no new variable. With the server's key a leaked
// table cannot be brute-forced over the 10^6 codes, as an unkeyed hash of six digits could.
import { createHmac, hkdfSync } from "node:crypto";
import type { EmailMessage } from "../auth/email-sender.js";
import { isSignInCode, newSignInCode } from "../auth/sign-in-code.js";

/** The HKDF label of the key: one key for this purpose (C13, levyrail-ops #5 8078226361). */
export const CONFIRMATION_CODE_LABEL = "confirmation-email-code-v1";

const ORG = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Exactly six decimal digits, nothing else. */
export const isConfirmationCode = isSignInCode;

/** Six digits from the CSPRNG, uniform, leading zeros kept (the sign-in code's generator). */
export const newConfirmationCode = newSignInCode;

/** HKDF-SHA-256 over the session secret, empty salt, the label above, 32 bytes. */
export function confirmationCodeKey(sessionSecret: string): Buffer {
  if (Buffer.byteLength(sessionSecret, "utf8") < 32)
    throw new RangeError("the secret is too short");
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(sessionSecret, "utf8"),
      Buffer.alloc(0),
      CONFIRMATION_CODE_LABEL,
      32,
    ),
  );
}

/**
 * What is stored for a code, never the digits: `HMAC-SHA-256(key, org_id ‖ 0x00 ‖ code)` in lower-case hex
 * (the 64 characters the table holds). The org is its canonical lower-case UUID text (36 bytes), so a
 * copied row cannot be moved to another org; the address is not in it, since a new address always
 * replaces the hash. The 0x00 keeps the two fields apart. The database compares the hex (`IS DISTINCT FROM`
 * inside the function), never a JS `===` of strings.
 */
export function confirmationCodeHmac(sessionSecret: string, orgId: string, code: string): string {
  if (!isConfirmationCode(code)) throw new RangeError("a confirmation code is six digits");
  if (!ORG.test(orgId)) throw new RangeError("the org is a lower-case UUID");
  return createHmac("sha256", confirmationCodeKey(sessionSecret))
    .update(orgId, "utf8")
    .update(Uint8Array.of(0))
    .update(code, "utf8")
    .digest("hex");
}

/**
 * The mail: the code and nothing else. It names no agency, org, person or link, so a stranger who
 * receives it learns nothing and has nothing to open.
 */
export function confirmationCodeMessage(to: string, code: string): EmailMessage {
  if (!isConfirmationCode(code)) throw new RangeError("a confirmation code is six digits");
  return {
    to,
    subject: "Your Levyrail confirmation code",
    text: `Someone asked to use this address for confirmation requests from Levyrail.\n\nThe code is ${code}. It works for 30 minutes.\nDo not give it to anyone. Levyrail never asks you for it.\n\nIf you did not expect this, ignore this message.`,
  };
}
