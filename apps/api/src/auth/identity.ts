import { createHash, createHmac, randomBytes } from "node:crypto";

/**
 * Normalises an e-mail address (ADR-005 §2.1 step 3): trimmed, lower case, at most 254
 * characters, exactly one `@` with something on both sides, no whitespace or control character.
 * Sub-addresses (`+tag`) are kept. Returns null for anything else; the database applies the same
 * check again.
 */
export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  if (email.length < 3 || email.length > 254) return null;
  // No whitespace, control or invisible format character anywhere.
  if (/[\s\p{Cc}\p{Cf}]/u.test(email)) return null;
  const at = email.indexOf("@");
  if (at <= 0 || at !== email.lastIndexOf("@") || at === email.length - 1) return null;
  return email;
}

/** A sign-in token: 32 random bytes, base64url (43 characters). Shown once, in the e-mail. */
export const newToken = (): string => randomBytes(32).toString("base64url");

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** Hex SHA-256 of a token, or null when the string cannot be a token (never reaches the database). */
export function tokenHash(token: unknown): string | null {
  if (typeof token !== "string" || !TOKEN.test(token)) return null;
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Keyed hashes of an IP or an address (ADR-005 §2.8): what is stored and what names a rate-limit
 * bucket. A bare hash of an IPv4 address can be reversed by trying all of them; the key
 * (`LEVYRAIL_IP_HASH_KEY`) prevents that. The purpose is part of the input, so the same value
 * hashed as an IP and as an e-mail never collides.
 */
export function keyedHash(key: string, purpose: "ip" | "email", value: string): string {
  return createHmac("sha256", key).update(`${purpose}\n${value}`, "utf8").digest("hex");
}

/**
 * The client address behind `hops` trusted proxies (ADR-005 §2.5). Each proxy appends the
 * address it saw to `X-Forwarded-For`, so the client is `hops` entries from the right; entries
 * further left are whatever the client sent and are never read. With 0 hops the header is
 * ignored. Null when the header is shorter than the configured chain: the caller refuses the
 * request rather than fall back to a spoofable value.
 */
export function clientIp(
  forwardedFor: string | undefined,
  socketAddress: string | undefined,
  hops: number,
): string | null {
  if (hops === 0) return socketAddress !== undefined && socketAddress !== "" ? socketAddress : null;
  const chain = (forwardedFor ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p !== "");
  const ip = chain[chain.length - hops];
  // An address only: digits, hex, dots and colons. Anything else is not from our proxy.
  return ip !== undefined && /^[0-9a-fA-F:.]{2,45}$/.test(ip) ? ip.toLowerCase() : null;
}
