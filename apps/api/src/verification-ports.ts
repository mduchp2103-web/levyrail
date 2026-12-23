// The key under which `expected` is hashed for a verification (ADR-032 §3.5, C13 levyrail-ops #4
// 7999910314): read from the environment at start-up, never a weaker hash when it is missing.
import { createHmac, hkdfSync } from "node:crypto";
import { jcs } from "@levyrail/contracts";

/** `LEVYRAIL_VERIFY_HASH_KEY` is set but not usable: start-up refuses it, never a weaker hash. */
export class VerifyHashKeyError extends Error {
  override readonly name = "VerifyHashKeyError";
}

/**
 * The key of `expected_sha256` (ADR-032 §3.5): `LEVYRAIL_VERIFY_HASH_KEY`, 64 lower-case hex digits.
 * Unset is `undefined` (the route answers 503); any other form, or the vault's own key
 * (`LEVYRAIL_PII_KEK`) in either spelling, throws, so a leak of one never opens the other.
 */
export function verifyHashKeyFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): Uint8Array | undefined {
  const raw = env.LEVYRAIL_VERIFY_HASH_KEY;
  if (raw === undefined || raw === "") return undefined;
  if (!/^[0-9a-f]{64}$/.test(raw))
    throw new VerifyHashKeyError("LEVYRAIL_VERIFY_HASH_KEY is not 64 lower-case hex digits");
  const key = Buffer.from(raw, "hex");
  const kek = env.LEVYRAIL_PII_KEK ?? "";
  if (kek !== "" && (kek.toLowerCase() === raw || Buffer.from(kek, "base64").equals(key)))
    throw new VerifyHashKeyError("LEVYRAIL_VERIFY_HASH_KEY must differ from LEVYRAIL_PII_KEK");
  return new Uint8Array(key);
}

const LABEL = Buffer.from("levyrail/verification-expected/v1\0", "utf8");

/**
 * HMAC-SHA256 hex of the JCS (RFC 8785) of `expected` under a key derived for this org:
 * `HKDF-SHA256(ikm = key, salt = empty, info = label (which ends in its one 0x00) ‖ the org id's 16 bytes, L = 32)`. A
 * short title cannot be guessed from its hash, and two orgs' hashes of the same `expected` differ
 * (ADR-032 §3.5, as C13 specified on 7999910314).
 */
export function expectedSha256(
  hashKey: Uint8Array,
  orgId: string,
  expected: { readonly [key: string]: unknown },
): string {
  const hex = orgId.replaceAll("-", "");
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new RangeError("orgId is not a UUID");
  const info = Buffer.concat([LABEL, Buffer.from(hex, "hex")]);
  const key = Buffer.from(hkdfSync("sha256", hashKey, Buffer.alloc(0), info, 32));
  return createHmac("sha256", key).update(jcs(expected), "utf8").digest("hex");
}
