import { ActionReceiptV1 } from "@levyrail/contracts/api";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { domainToASCII, domainToUnicode } from "node:url";

/**
 * Normalises an e-mail address (ADR-005 §2.1 step 3): trimmed, lower case, at most 254
 * bytes of UTF-8 (the database counts bytes), exactly one `@` with something on both sides, no whitespace or control character,
 * none of `< > ( ) [ ] \ , ; : "` or `=?` in the local part, no invisible code point, and a domain of canonical IDNA labels (ADR-005 §7 item 3).
 * Sub-addresses (`+tag`) are kept. Returns null for anything else; the database applies the same
 * check again.
 */
export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // NFC, so one address typed composed or decomposed is one person and one limit; and again
  // after lower-casing, which can leave a letter and its accent uncomposed ("J̌" → "ǰ").
  const email = raw.normalize("NFC").trim().toLowerCase().normalize("NFC");
  if (email.length < 3 || Buffer.byteLength(email, "utf8") > 254) return null;
  // No whitespace, control or invisible format character anywhere.
  if (/[\s\p{Cc}\p{Cf}]/u.test(email)) return null;
  const at = email.indexOf("@");
  if (at <= 0 || at !== email.lastIndexOf("@") || at === email.length - 1) return null;
  // One plain address (ADR-005 §7 item 3): the characters that end or change an address when a mail provider
  // reads `to` (an address list, a display name, a comment, a quoted name) are refused, also in their
  // compatibility forms (NFKC) and as an RFC 2047 encoded word; the domain is dot-separated labels that are
  // already in the canonical IDNA form, so that one mailbox is one string and one set of limits.
  if (INVISIBLE.test(email)) return null;
  const compat = email.normalize("NFKC");
  const local = email.slice(0, at);
  const compatAt = compat.indexOf("@");
  if (compatAt !== compat.lastIndexOf("@") || compatAt <= 0) return null;
  for (const part of [local, compat.slice(0, compatAt)])
    if (ADDRESS_SPECIALS.test(part) || part.includes("=?") || DOT_MISUSE.test(part)) return null;
  const domain = email.slice(at + 1);
  if (!DOMAIN.test(domain)) return null;
  const ascii = domainToASCII(domain);
  if (ascii === "" || domainToUnicode(ascii) !== domain) return null;
  if (ascii.length > 253 || ascii.split(".").some((label) => label.length > 63)) return null;
  return email;
}

const ADDRESS_SPECIALS = /[<>()[\]\\,;:"]/u;
const DOT_MISUSE = /^\.|\.$|\.\./u;
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/u;
const LABEL = "[\\p{L}\\p{N}\\p{M}](?:[\\p{L}\\p{N}\\p{M}-]*[\\p{L}\\p{N}\\p{M}])?";
const DOMAIN = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`, "u");

/**
 * A user's name as the public contract has it (#441): `null` when there is none. `users.display_name`
 * is NOT NULL, so "none" is the empty string, or text a reader cannot see (blank, zero-width,
 * fillers, control characters): the one rule of the receipt (spec §3.2 rule 9, `freeText`). A real
 * name is returned exactly as stored.
 */
const READABLE = ActionReceiptV1.shape.events.element.shape.reason;
export const nameOrNull = (name: string | null | undefined): string | null =>
  name !== null && name !== undefined && READABLE.safeParse(name).success ? name : null;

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
export function keyedHash(key: string, purpose: "ip" | "email" | "global", value: string): string {
  // With a short or empty key the hash of an IPv4 address can be reversed by trying them all.
  if (Buffer.byteLength(key, "utf8") < 32) throw new RangeError("the hash key is too short");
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
  if (hops === 0) return canonicalIp(socketAddress);
  const chain = (forwardedFor ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p !== "");
  return canonicalIp(chain[chain.length - hops]);
}

/**
 * One textual form per address, or null when the string is not an IP address: an IPv4-mapped
 * IPv6 address becomes its IPv4 form, IPv6 is lower case with zero runs compressed. Without this
 * one client could have several hashes, and so several rate-limit buckets.
 */
export function canonicalIp(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const kind = isIP(raw);
  if (kind === 4) return raw;
  if (kind !== 6 || raw.includes("%")) return null;
  // The URL parser canonicalises an IPv6 host (lower case, `::`, mapped IPv4 as hex groups).
  const host = new URL(`http://[${raw}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mapped?.[1] === undefined || mapped[2] === undefined) return host;
  const hi = Number.parseInt(mapped[1], 16);
  const lo = Number.parseInt(mapped[2], 16);
  return `${String(hi >> 8)}.${String(hi & 255)}.${String(lo >> 8)}.${String(lo & 255)}`;
}
