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

/**
 * HMAC-SHA256 hex of the JCS of `expected` under a key derived for this org (HKDF-SHA256, label
 * `verification-expected-v1`, the org id as info), so a short title cannot be guessed from its hash
 * and no two orgs' hashes can be compared (ADR-032 §3.5).
 */
export function expectedSha256(
  hashKey: Uint8Array,
  orgId: string,
  expected: { readonly [key: string]: unknown },
): string {
  const key = Buffer.from(
    hkdfSync("sha256", hashKey, Buffer.alloc(0), `verification-expected-v1:${orgId}`, 32),
  );
  return createHmac("sha256", key).update(jcs(expected), "utf8").digest("hex");
}
