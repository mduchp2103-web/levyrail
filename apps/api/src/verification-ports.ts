// The key under which `expected` is hashed for a verification (ADR-032 §3.5, C13 levyrail-ops #4
// 7999910314): read from the environment at start-up, never a weaker hash when it is missing.
import { createHmac, hkdfSync } from "node:crypto";
import { jcs } from "@levyrail/contracts";

/** `LEVYRAIL_VERIFY_HASH_KEY` is set but not usable: start-up refuses it, never a weaker hash. */
export class VerifyHashKeyError extends Error {
  override readonly name = "VerifyHashKeyError";
}

/**
 * The other secrets the API holds (ADR-032 §3.5: a key of one purpose is never another's). A leak of
 * any of them must not open the hash of `expected`, and rotating one must not change what the other
 * means, so start-up refuses a hash key that is the same material in any form it is written in.
 */
export const OTHER_KEY_VARIABLES = [
  "LEVYRAIL_PII_KEK",
  "LEVYRAIL_API_KEY_PEPPER",
  "LEVYRAIL_CONNECTOR_SECRET_KEY",
  "LEVYRAIL_CONNECTOR_SECRET_KEY_SECONDARY",
  "LEVYRAIL_CHAT_CODE_KEY",
  "LEVYRAIL_IP_HASH_KEY",
  "LEVYRAIL_SESSION_SECRET",
] as const;

/** True when `value` is `key` as text (any case), as base64 or base64url, as hex, or as its own bytes. */
function sameMaterial(value: string, raw: string, key: Buffer): boolean {
  return (
    value.toLowerCase() === raw ||
    Buffer.from(value, "base64").equals(key) ||
    Buffer.from(value, "base64url").equals(key) ||
    (/^(?:[0-9a-fA-F]{2})+$/.test(value) && Buffer.from(value, "hex").equals(key)) ||
    Buffer.from(value, "utf8").equals(key)
  );
}

/**
 * The key of `expected_sha256` (ADR-032 §3.5): `LEVYRAIL_VERIFY_HASH_KEY`, 64 lower-case hex digits
 * (`openssl rand -hex 32`). Unset is `undefined` (the route answers 503); any other form, or the
 * same material as another key the API holds (`OTHER_KEY_VARIABLES`), throws, so a leak of one
 * never opens the other.
 */
export function verifyHashKeyFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): Uint8Array | undefined {
  const raw = env.LEVYRAIL_VERIFY_HASH_KEY;
  if (raw === undefined || raw === "") return undefined;
  if (!/^[0-9a-f]{64}$/.test(raw))
    throw new VerifyHashKeyError("LEVYRAIL_VERIFY_HASH_KEY is not 64 lower-case hex digits");
  const key = Buffer.from(raw, "hex");
  for (const name of OTHER_KEY_VARIABLES) {
    const other = env[name] ?? "";
    if (other !== "" && sameMaterial(other, raw, key))
      throw new VerifyHashKeyError(`LEVYRAIL_VERIFY_HASH_KEY must differ from ${name}`);
  }
  // An all-zero key, or any one byte repeated, is the placeholder left in an environment: anyone
  // who has read the ADR could compute every org's `expected_sha256` (C13, 8010170148).
  if (key.every((b) => b === key[0]))
    throw new VerifyHashKeyError(
      "LEVYRAIL_VERIFY_HASH_KEY must not repeat one byte (a placeholder)",
    );
  return new Uint8Array(key);
}

const EXPECTED_LABEL = "levyrail/verification-expected/v1";
const REQUEST_LABEL = "levyrail/verification-request/v1";

/**
 * HMAC-SHA256 hex of the JCS (RFC 8785) of `value` under a key derived for this org and this
 * purpose: `HKDF-SHA256(ikm = key, salt = empty, info = label ‖ 0x00 ‖ the org id's 16 bytes, L = 32)`.
 * The label keeps the purposes apart, so one key never stands for two meanings.
 */
function keyedHash(
  hashKey: Uint8Array,
  label: string,
  orgId: string,
  value: { readonly [key: string]: unknown },
): string {
  const hex = orgId.replaceAll("-", "");
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new RangeError("orgId is not a UUID");
  const info = Buffer.concat([Buffer.from(`${label}\0`, "utf8"), Buffer.from(hex, "hex")]);
  const key = Buffer.from(hkdfSync("sha256", hashKey, Buffer.alloc(0), info, 32));
  return createHmac("sha256", key).update(jcs(value), "utf8").digest("hex");
}

/**
 * `expected_sha256` (ADR-032 §3.5, as C13 specified on 7999910314): a short title cannot be guessed
 * from its hash, and two orgs' hashes of the same `expected` differ.
 */
export function expectedSha256(
  hashKey: Uint8Array,
  orgId: string,
  expected: { readonly [key: string]: unknown },
): string {
  return keyedHash(hashKey, EXPECTED_LABEL, orgId, expected);
}

/**
 * `request_sha256`, the replay check of the idempotency key (ADR-032 §3.5): the body holds
 * `expected`, so it is keyed too, under its own derivation (C13's S3 on #1928, 8001645052).
 */
export function requestSha256(
  hashKey: Uint8Array,
  orgId: string,
  body: { readonly [key: string]: unknown },
): string {
  return keyedHash(hashKey, REQUEST_LABEL, orgId, body);
}
