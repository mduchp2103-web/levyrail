import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * The session cookie and the CSRF token (ADR-005 §2.3). Pure functions: no database, no clock.
 *
 * Cookie `__Host-levyrail_session` = `<session id>.<secret>.<signature>`:
 * - the id is the uuid of the server-side `sessions` row;
 * - the secret is 32 random bytes; only its SHA-256 is stored, so a database dump holds no
 *   usable cookie;
 * - the signature is HMAC-SHA256(`LEVYRAIL_SESSION_SECRET`, id + "." + secret), exactly as the
 *   ADR writes it. It is checked before any database read, so a forged cookie costs nothing. The
 *   CSRF input starts with "csrf:", which a uuid never does, so the two can never be confused.
 *
 * CSRF, signed double submit: cookie `__Host-levyrail_csrf` (readable by the page) holds
 * HMAC(secret key, "csrf:" + session id). A write must send the same value in `X-CSRF-Token`.
 * It is bound to the session, so a cookie planted from another origin does not match.
 */
export const SESSION_COOKIE = "__Host-levyrail_session";
export const CSRF_COOKIE = "__Host-levyrail_csrf";
export const CSRF_HEADER = "X-CSRF-Token";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const B64URL_32 = /^[A-Za-z0-9_-]{43}$/;

function assertKey(key: string): void {
  if (Buffer.byteLength(key, "utf8") < 32)
    throw new RangeError("LEVYRAIL_SESSION_SECRET must be at least 32 bytes");
}

const mac = (key: string, text: string): string =>
  createHmac("sha256", key).update(text, "utf8").digest("base64url");

/** Constant-time equality of two strings of any length (never throws). */
export function safeEqual(a: string, b: string): boolean {
  const x = createHash("sha256").update(a, "utf8").digest();
  const y = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(x, y);
}

export interface NewSessionSecret {
  /** Goes into the cookie, once. */
  readonly secret: string;
  /** Hex SHA-256 of the secret: what the database stores and `resolve_session` compares. */
  readonly secretHash: string;
}

export function newSessionSecret(): NewSessionSecret {
  const secret = randomBytes(32).toString("base64url");
  return { secret, secretHash: sessionSecretHash(secret) };
}

export const sessionSecretHash = (secret: string): string =>
  createHash("sha256").update(secret, "utf8").digest("hex");

/** The cookie value for a session. */
export function sealSession(key: string, sessionId: string, secret: string): string {
  assertKey(key);
  if (!UUID.test(sessionId) || !B64URL_32.test(secret)) throw new RangeError("not a session");
  return `${sessionId}.${secret}.${mac(key, `${sessionId}.${secret}`)}`;
}

export interface OpenedSession {
  readonly sessionId: string;
  readonly secretHash: string;
}

/**
 * Reads a cookie value. Null unless it has the exact shape and a valid signature: only then is
 * the database asked (`resolve_session(id, secret_hash)`), which still decides whether the
 * session exists, matches, and is active.
 */
export function openSession(key: string, value: string | undefined): OpenedSession | null {
  assertKey(key);
  if (value === undefined || value.length > 200) return null;
  const parts = value.split(".");
  if (parts.length !== 3) return null;
  const [sessionId, secret, signature] = parts as [string, string, string];
  if (!UUID.test(sessionId) || !B64URL_32.test(secret)) return null;
  if (!safeEqual(signature, mac(key, `${sessionId}.${secret}`))) return null;
  return { sessionId, secretHash: sessionSecretHash(secret) };
}

/** The CSRF token of a session. */
export function csrfToken(key: string, sessionId: string): string {
  assertKey(key);
  return mac(key, `csrf:${sessionId}`);
}

/**
 * The session tag of ADR-005 §9: `base64url(HMAC-SHA256(secret, "tag:" + session id))`, 43
 * characters. Stable for one session, different between sessions, not the CSRF token (its input
 * starts with "csrf:"), not reversible, and it names no org or user. Sent on answers
 * (`Levyrail-Session`) and compared with `Levyrail-Expected-Session`; it is not a credential.
 */
export function sessionTag(key: string, sessionId: string): string {
  assertKey(key);
  return mac(key, `tag:${sessionId}`);
}

/** True only when the presented header value is this session's token. */
export function csrfMatches(
  key: string,
  sessionId: string,
  presented: string | undefined,
): boolean {
  if (presented === undefined || presented.length > 200) return false;
  return safeEqual(presented, csrfToken(key, sessionId));
}

/** One named cookie from a `Cookie` header; null when absent or sent more than once. */
export function readCookie(header: string | undefined, name: string): string | null {
  if (header === undefined) return null;
  let found: string | null = null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0 || part.slice(0, eq).trim() !== name) continue;
    // Two cookies with one name: a browser never sends that for a `__Host-` cookie. Refuse.
    if (found !== null) return null;
    found = part.slice(eq + 1).trim();
  }
  return found;
}

const BASE = "Path=/; Secure; SameSite=Strict";

/**
 * `Set-Cookie` values for a new session. The `__Host-` prefix makes the browser require
 * `Secure`, `Path=/` and no `Domain`. `maxAgeSeconds` is the session's remaining life; the
 * server row is what really ends a session.
 */
export function sessionCookies(
  key: string,
  sessionId: string,
  secret: string,
  maxAgeSeconds: number,
): [string, string] {
  if (!Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds < 1)
    throw new RangeError("maxAgeSeconds must be a positive integer");
  const age = `Max-Age=${String(maxAgeSeconds)}`;
  return [
    `${SESSION_COOKIE}=${sealSession(key, sessionId, secret)}; ${BASE}; HttpOnly; ${age}`,
    // Readable by the page (no HttpOnly): it must copy the value into the header.
    `${CSRF_COOKIE}=${csrfToken(key, sessionId)}; ${BASE}; ${age}`,
  ];
}

/** `Set-Cookie` values that remove both cookies (sign-out, or an invalid session). */
export function clearedCookies(): [string, string] {
  return [
    `${SESSION_COOKIE}=; ${BASE}; HttpOnly; Max-Age=0`,
    `${CSRF_COOKIE}=; ${BASE}; Max-Age=0`,
  ];
}
