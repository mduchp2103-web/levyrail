// The pure parts of the owner's second step (ADR-005 §18): a TOTP code (RFC 6238, HMAC-SHA1, 30 s,
// 6 digits) and the short cookie that a right code earns. Nothing here reads a request, a table or
// the clock: the caller passes `nowMs`, the environment and the session id.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const STEP_SECONDS = 30;
export const COOKIE_LIFE_SECONDS = 600;
export const MIN_SECRET_BYTES = 20; // 160 bits
const COOKIE_VERSION = "v1";
const COOKIE_LABEL = "levyrail owner cookie v1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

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

const same = (a: string, b: string): boolean => {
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
    if (same(totpCode(secret, step), code) && found === null) found = step;
  }
  return found;
}

export interface OwnerConfig {
  readonly ownerId: string;
  readonly secret: Uint8Array;
}

/**
 * The owner from the environment: a UUID and a base32 secret of at least 160 bits. Anything else,
 * set wrongly or not set, is nobody (null); the caller logs the name of the variable, never a value.
 */
export function ownerConfig(env: {
  readonly LEVYRAIL_OWNER_USER_ID?: string;
  readonly LEVYRAIL_OWNER_TOTP_SECRET?: string;
}): OwnerConfig | null {
  const id = env.LEVYRAIL_OWNER_USER_ID;
  const raw = env.LEVYRAIL_OWNER_TOTP_SECRET;
  if (id === undefined || raw === undefined || !UUID.test(id)) return null;
  const secret = base32Decode(raw);
  if (secret === null || secret.length < MIN_SECRET_BYTES) return null;
  return { ownerId: id.toLowerCase(), secret };
}

/** The key of the cookie: its own label, so the secret is never used as a key directly. */
export function ownerCookieKey(secret: Uint8Array): Buffer {
  return createHmac("sha256", secret).update(COOKIE_LABEL).digest();
}

const sessionHash = (sessionId: string): string =>
  createHash("sha256").update(sessionId).digest("hex");

const macOf = (key: Buffer, ownerId: string, sessionId: string, exp: number): string =>
  createHmac("sha256", key)
    .update(`${COOKIE_VERSION}|${ownerId.toLowerCase()}|${sessionHash(sessionId)}|${String(exp)}`)
    .digest("base64url");

export interface CookieInput {
  readonly key: Buffer;
  readonly ownerId: string;
  readonly sessionId: string;
  readonly nowMs: number;
}

/** `v1.<expiry in seconds>.<mac>`: neither the owner's id nor the session id is in it. */
export function issueOwnerCookie(input: CookieInput): string {
  const exp = Math.floor(input.nowMs / 1000) + COOKIE_LIFE_SECONDS;
  return `${COOKIE_VERSION}.${String(exp)}.${macOf(input.key, input.ownerId, input.sessionId, exp)}`;
}

/** True only for an unexpired cookie made for this owner and this session with this key. */
export function verifyOwnerCookie(input: CookieInput & { readonly value: string }): boolean {
  const parts = input.value.split(".");
  if (parts.length !== 3) return false;
  const [version, expText, mac] = parts as [string, string, string];
  if (version !== COOKIE_VERSION || !/^[0-9]{1,12}$/.test(expText)) return false;
  const exp = Number(expText);
  const left = exp * 1000 - input.nowMs;
  if (left <= 0 || left > COOKIE_LIFE_SECONDS * 1000) return false;
  return same(macOf(input.key, input.ownerId, input.sessionId, exp), mac);
}
