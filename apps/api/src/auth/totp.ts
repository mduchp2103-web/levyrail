// TOTP (RFC 6238: HMAC-SHA1, 30 s, 6 digits) and base 32, shared by the owner's second step (ADR-005
// §18) and the customers' (ADR-041 §2.2). Pure: nothing here reads a request, a table or the clock.
import { createHmac, timingSafeEqual } from "node:crypto";

export const STEP_SECONDS = 30;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** RFC 4648 base32, upper case, without the trailing `=` (authenticator apps take none). */
export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET.charAt((value >> bits) & 31);
      value &= (1 << bits) - 1;
    }
  }
  return bits === 0 ? out : out + ALPHABET.charAt((value << (5 - bits)) & 31);
}

/** RFC 4648 base32, case and spaces ignored, trailing `=` ignored; null for anything else or nothing. */
export function base32Decode(text: string): Uint8Array | null {
  const clean = text.replace(/[\s]/g, "").replace(/=+$/, "").toUpperCase();
  if (clean.length === 0) return null;
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) return null;
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >> bits) & 0xff);
      value &= (1 << bits) - 1;
    }
  }
  return out.length === 0 ? null : Uint8Array.from(out);
}

/** The 6-digit code of one time step (HOTP, RFC 4226, with the counter = the step). */
export function totpCode(secret: Uint8Array, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", secret).update(counter).digest();
  const offset = (mac[mac.length - 1] ?? 0) & 0x0f;
  const bin =
    (((mac[offset] ?? 0) & 0x7f) << 24) |
    ((mac[offset + 1] ?? 0) << 16) |
    ((mac[offset + 2] ?? 0) << 8) |
    (mac[offset + 3] ?? 0);
  return String(bin % 1_000_000).padStart(6, "0");
}

/** Constant-time equality of two short texts; a different length is unequal at once. */
export const sameText = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * The time step whose code is `code`, among the previous, the current and the next step, or null.
 * All three are always compared, with a constant-time comparison, so the time does not say which.
 */
export function matchingStep(secret: Uint8Array, code: string, nowMs: number): number | null {
  if (!/^[0-9]{6}$/.test(code)) return null;
  const current = Math.floor(nowMs / 1000 / STEP_SECONDS);
  let found: number | null = null;
  for (const step of [current - 1, current, current + 1]) {
    if (sameText(totpCode(secret, step), code) && found === null) found = step;
  }
  return found;
}
