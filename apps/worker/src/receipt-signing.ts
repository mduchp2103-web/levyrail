import { type KeyObject, createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { ReceiptIssuer, ReceiptKid } from "@levyrail/contracts/api";
import { type Db, listReceiptSigningKeys } from "@levyrail/db";

/**
 * The worker's receipt signing key (ADR-018a §2.2). The private key lives only in the worker's
 * environment (`LEVYRAIL_RECEIPT_SIGNING_KEY`, PKCS#8 DER in base64; `LEVYRAIL_RECEIPT_SIGNING_KID`),
 * the issuer in `LEVYRAIL_RECEIPT_ISSUER` (the API's value). Nothing here is ever logged or put in
 * an error but the `kid` and a fixed reason code: never key material, never the raw variable.
 *
 * A key that cannot be used never stops the worker: signing is off, other jobs run as before, and
 * signing jobs wait (§2.2, §2.5).
 */

/** Why signing is off; the one log line `receipt_signing_unavailable` carries this code. */
export type SigningOffReason =
  /** No key set (local development, tests that do not sign). */
  | "not_configured"
  /** The key is set but is not an Ed25519 private key in PKCS#8 DER, base64. */
  | "key_malformed"
  /** The `kid` is missing or not `lr-<yyyymm>-<8 hex>` of the derived public key. */
  | "kid_malformed"
  /** `LEVYRAIL_RECEIPT_ISSUER` is missing or not an issuer the key table admits. */
  | "issuer_malformed"
  /** No row of this issuer has this `kid`. */
  | "key_not_found"
  /** The row's public key is not the one derived from the private key. */
  | "key_mismatch"
  /** The row's `activated_at` is still ahead. */
  | "not_active"
  | "retired"
  | "revoked"
  /** `record_receipt_signature` refused the key (`receipt_key_unusable`) while signing. */
  | "key_unusable"
  /** Reading the key row failed (database unreachable, timeout); read again at the next check. */
  | "key_check_failed"
  /**
   * The worker's own signature did not verify with the published key; nothing was stored. Signing
   * stays off until the worker restarts (the key's row is fine, so a re-read would not help).
   */
  | "self_verify_failed";

/** A key read from the environment and checked for its own consistency (not yet the database). */
export interface SigningKey {
  readonly kid: string;
  readonly issuer: string;
  /** Opaque: printing it shows no key material. */
  readonly privateKey: KeyObject;
  /** The raw 32-byte Ed25519 public key derived from `privateKey`. */
  readonly publicKey: Uint8Array;
}

export type SigningConfig =
  | { readonly state: "configured"; readonly key: SigningKey }
  | { readonly state: "off"; readonly kid: string | null; readonly reason: SigningOffReason };

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Reads the three variables. An empty variable counts as unset. ASCII whitespace in the key is
 * dropped first (a key pasted with a trailing newline, or wrapped), any other character outside
 * base64 makes it malformed. The base64 text is not kept: only the `KeyObject` made from it.
 */
export function readSigningConfig(
  env: Record<string, string | undefined>,
  runtime: "development" | "staging" | "production",
): SigningConfig {
  const rawKey = (env.LEVYRAIL_RECEIPT_SIGNING_KEY ?? "").replace(/[ \t\r\n]/g, "");
  const rawKid = env.LEVYRAIL_RECEIPT_SIGNING_KID ?? "";
  const kid = ReceiptKid.safeParse(rawKid).success ? rawKid : null;
  if (rawKey === "") return { state: "off", kid, reason: "not_configured" };
  let privateKey: KeyObject;
  let publicKey: Uint8Array;
  try {
    if (!BASE64.test(rawKey) || rawKey.length % 4 !== 0) throw new Error("not base64");
    const der = Buffer.from(rawKey, "base64");
    privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("not ed25519");
    // The parser ignores bytes after the DER: a key with any is not the key that was meant.
    if (privateKey.export({ format: "der", type: "pkcs8" }).length !== der.length)
      throw new Error("trailing bytes");
    publicKey = derivePublicKey(privateKey);
    if (publicKey.length !== 32) throw new Error("not 32 bytes");
  } catch {
    // Nothing of the variable or of the parser's message is kept.
    return { state: "off", kid, reason: "key_malformed" };
  }
  const h = createHash("sha256").update(publicKey).digest("hex").slice(0, 8);
  if (kid === null || kid.slice(10) !== h) return { state: "off", kid, reason: "kid_malformed" };
  const issuer = env.LEVYRAIL_RECEIPT_ISSUER ?? "";
  // As the API: http://localhost is admitted in development only.
  if (
    !ReceiptIssuer.safeParse(issuer).success ||
    (!issuer.startsWith("https://") && runtime !== "development")
  )
    return { state: "off", kid, reason: "issuer_malformed" };
  return { state: "configured", key: { kid, issuer, privateKey, publicKey } };
}

/** The raw Ed25519 public key of a private key. */
function derivePublicKey(privateKey: KeyObject): Uint8Array {
  const x = createPublicKey(privateKey).export({ format: "jwk" }).x ?? "";
  return new Uint8Array(Buffer.from(x, "base64url"));
}

export type KeyCheck =
  { readonly usable: true } | { readonly usable: false; readonly reason: SigningOffReason };

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * Compares the configured key with its row (§2.2): the row of this issuer and `kid` exists, its
 * public key equals the derived one, it is active at `now`, neither retired nor revoked. The key
 * table is a global reference table readable by the worker's role (no org needed).
 */
export async function checkSigningKey(db: Db, key: SigningKey, now: Date): Promise<KeyCheck> {
  const row = (await listReceiptSigningKeys(db, key.issuer)).find((r) => r.kid === key.kid);
  if (row === undefined) return { usable: false, reason: "key_not_found" };
  // Derived again from the private key: the key that signs is the one compared with the row.
  if (!sameBytes(row.publicKey, derivePublicKey(key.privateKey)))
    return { usable: false, reason: "key_mismatch" };
  if (row.status === "revoked") return { usable: false, reason: "revoked" };
  if (row.status === "retired") return { usable: false, reason: "retired" };
  if (row.activatedAt > now) return { usable: false, reason: "not_active" };
  return { usable: true };
}

/** How often a worker with signing off reads the key row again (§2.2: at most every 10 minutes). */
export const SIGNING_RECHECK_MS = 600_000;

/**
 * Whether this worker signs now. Starts off; `refresh` reads the key row at most every
 * `SIGNING_RECHECK_MS` while off (and once at start). `turnOff` is for a refusal
 * `receipt_key_unusable` while signing (§2.4): signing stops at once, and the row is read again
 * after the same interval. One log line per change to off, with the `kid` and the reason only.
 * A failed read of the row is off (`key_check_failed`), never an exception: the worker goes on.
 * A refusal that lands while a read is under way wins over that read's result.
 */
export class SigningGate {
  #on = false;
  /** Bumped by `turnOff`: a read that started before a refusal does not turn signing back on. */
  #epoch = 0;
  /** A signer whose own signature did not verify stays off until restart: the row is fine. */
  #stuck = false;
  #checkedAt: number | null = null;
  #lastReason: SigningOffReason | null = null;

  constructor(
    private readonly config: SigningConfig,
    private readonly log: (line: string) => void,
  ) {}

  get on(): boolean {
    return this.#on;
  }

  /** The configured key, or `null` when none is configured. */
  get key(): SigningKey | null {
    return this.config.state === "configured" ? this.config.key : null;
  }

  async refresh(db: Db, now: Date): Promise<boolean> {
    if (this.#on) return true;
    if (this.#stuck) return false;
    if (this.#checkedAt !== null && now.getTime() - this.#checkedAt < SIGNING_RECHECK_MS)
      return false;
    this.#checkedAt = now.getTime();
    if (this.config.state === "off") {
      this.#off(this.config.kid, this.config.reason);
      return false;
    }
    const epoch = this.#epoch;
    let check: KeyCheck;
    try {
      check = await checkSigningKey(db, this.config.key, now);
    } catch {
      // The error is not logged: a driver message can carry connection details.
      check = { usable: false, reason: "key_check_failed" };
    }
    if (epoch !== this.#epoch) return false;
    if (check.usable) {
      this.#on = true;
      this.#lastReason = null;
      return true;
    }
    this.#off(this.config.key.kid, check.reason);
    return false;
  }

  turnOff(now: Date, reason: SigningOffReason): void {
    this.#epoch++;
    if (reason === "self_verify_failed") this.#stuck = true;
    this.#on = false;
    this.#checkedAt = now.getTime();
    this.#off(this.key?.kid ?? null, reason);
  }

  #off(kid: string | null, reason: SigningOffReason): void {
    if (this.#lastReason === reason) return;
    this.#lastReason = reason;
    this.log(`receipt_signing_unavailable kid=${kid ?? "-"} reason=${reason}`);
  }
}
