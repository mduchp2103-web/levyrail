// What `POST /v1/verifications` takes from outside the route (ADR-032 §3.2, §3.5): the registry of
// verifiable types, and the key under which `expected` is hashed. Both are ports so the route can
// ship before either is wired; unwired, the route refuses honestly and never passes anything.
import { createHmac, hkdfSync } from "node:crypto";
import { jcs } from "@levyrail/contracts";

/** How a type names the object that is read (ADR-032 §3.2 "type"). */
export type ObjectRule = "in_payload" | "from_caller" | "by_key";

/** A type the registry lists as verifiable: its provider, its object rule and its `prepare`. */
export interface VerifiableType {
  /** The connector provider whose account reads the object (`notion`, `slack`, …). */
  readonly provider: string;
  readonly objectRule: ObjectRule;
  /**
   * Validates `expected` as the type's adapter validates a proposal's payload and returns the
   * canonical payload and, for `in_payload`, the object id inside it. Throws `AdapterPayloadError`
   * for a payload the adapter refuses.
   */
  prepare(expected: { readonly [key: string]: unknown }): {
    readonly payload: { readonly [key: string]: unknown };
    readonly objectId: string | null;
    /** `expected.account` when the adapter carries one (ADR-032 §3.2 `account_mismatch`). */
    readonly account: string | null;
  };
}

export interface VerificationDeps {
  /** The registry; null when the type is not listed as verifiable. */
  readonly typeOf: (type: string) => VerifiableType | null;
  /** 32 random bytes; `expected_sha256` is keyed per org from it. Absent: the route answers 503. */
  readonly hashKey?: Uint8Array;
  /** The longest a `sync` call waits for the read (ADR-032 §3.2: 10 seconds). */
  readonly syncWaitMs?: number;
  /** How often a waiting call looks at the record again. */
  readonly pollMs?: number;
}

export const SYNC_WAIT_MS = 10_000;
export const POLL_MS = 200;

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
  if (kek !== "" && (kek === raw || Buffer.from(kek, "base64").equals(key)))
    throw new VerifyHashKeyError("LEVYRAIL_VERIFY_HASH_KEY must differ from LEVYRAIL_PII_KEK");
  return new Uint8Array(key);
}

const LABEL = Buffer.from("levyrail/verification-expected/v1\0", "utf8");

/**
 * HMAC-SHA256 hex of the JCS (RFC 8785) of `expected` under a key derived for this org:
 * `HKDF-SHA256(ikm = key, salt = empty, info = label ‖ 0x00 ‖ the org id's 16 bytes, L = 32)`. A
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
