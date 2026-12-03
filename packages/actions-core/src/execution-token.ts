// The execution token of a delegated action (ADR-007 §2.3; docs/lev-012/spec.md §7). Pure code:
// the database stores the row (`execution_tokens`) and enforces the single issue; the token string
// and its MAC are made and checked here. No network, no database.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

const VERSION = "lrx1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX_SHA256 = /^[0-9a-f]{64}$/;
const KID = /^[A-Za-z0-9_-]{1,32}$/;
const MAC = /^[A-Za-z0-9_-]{43}$/; // 32 bytes, base64url, no padding
const SECONDS = /^[1-9][0-9]{0,15}$/;
const MAX_TOKEN_LENGTH = 256;
const MIN_KEY_BYTES = 32;

/** Raised at start-up for a missing or unusable key: the API and the worker must not start. */
export class TokenKeyError extends Error {
  override readonly name = "TokenKeyError";
}

/** The keys by `kid`, and the one that signs. Never printed: it has no readable own property. */
export interface TokenKeys {
  readonly activeKid: string;
}
const SECRETS = new WeakMap<TokenKeys, ReadonlyMap<string, Buffer>>();

/**
 * `LEVYRAIL_TOKEN_KEYS` is `kid=secret,kid=secret` (secret: base64url, at least 32 random bytes);
 * `LEVYRAIL_TOKEN_ACTIVE_KID` names the key that signs. To rotate: add a key, make it active, and
 * keep the old one for at least the longest lifetime of a token (600 s).
 */
export function loadTokenKeys(env: Readonly<Record<string, string | undefined>>): TokenKeys {
  const raw = env.LEVYRAIL_TOKEN_KEYS;
  const active = env.LEVYRAIL_TOKEN_ACTIVE_KID;
  if (raw === undefined || raw === "") throw new TokenKeyError("LEVYRAIL_TOKEN_KEYS is not set");
  if (active === undefined || active === "") {
    throw new TokenKeyError("LEVYRAIL_TOKEN_ACTIVE_KID is not set");
  }
  const secrets = new Map<string, Buffer>();
  for (const entry of raw.split(",")) {
    const parts = entry.split("=");
    const [kid, secret] = parts;
    if (parts.length !== 2 || kid === undefined || secret === undefined || !KID.test(kid)) {
      throw new TokenKeyError(
        "LEVYRAIL_TOKEN_KEYS: each entry is kid=secret, kid of 1-32 [A-Za-z0-9_-]",
      );
    }
    if (secrets.has(kid)) throw new TokenKeyError(`LEVYRAIL_TOKEN_KEYS: kid ${kid} appears twice`);
    const bytes = /^[A-Za-z0-9_-]+$/.test(secret)
      ? Buffer.from(secret, "base64url")
      : Buffer.alloc(0);
    if (bytes.length < MIN_KEY_BYTES) {
      throw new TokenKeyError(
        `LEVYRAIL_TOKEN_KEYS: the key ${kid} is not base64url of at least ${MIN_KEY_BYTES} bytes`,
      );
    }
    secrets.set(kid, bytes);
  }
  if (!secrets.has(active)) {
    throw new TokenKeyError("LEVYRAIL_TOKEN_ACTIVE_KID names no key of LEVYRAIL_TOKEN_KEYS");
  }
  const keys: TokenKeys = Object.freeze({ activeKid: active });
  SECRETS.set(keys, secrets);
  return keys;
}

/** What the MAC binds (ADR-007 §2.3). All of it is read from the stored row, never from the caller. */
export interface TokenBinding {
  readonly tokenId: string;
  readonly actionId: string;
  readonly orgId: string;
  readonly snapshotHash: string;
  readonly reservationId: string;
  /** Whole Unix seconds: the token carries them and the row's `expires_at` has no fraction. */
  readonly expiresAtSeconds: number;
}

function checkBinding(b: TokenBinding): void {
  for (const id of [b.tokenId, b.actionId, b.orgId, b.reservationId]) {
    if (!UUID.test(id)) throw new TypeError("a token binds lower-case UUIDs");
  }
  if (!HEX_SHA256.test(b.snapshotHash))
    throw new TypeError("snapshotHash is lower-case hex SHA-256");
  if (!Number.isSafeInteger(b.expiresAtSeconds) || b.expiresAtSeconds < 1) {
    throw new TypeError("expiresAtSeconds is a positive whole number of seconds");
  }
}

function mac(secret: Buffer, kid: string, b: TokenBinding): string {
  const text = [
    VERSION,
    kid,
    b.tokenId,
    b.actionId,
    b.orgId,
    b.snapshotHash,
    b.reservationId,
    String(b.expiresAtSeconds),
  ].join("|");
  return createHmac("sha256", secret).update(text).digest("base64url");
}

const sha256Hex = (s: string): string => createHash("sha256").update(s).digest("hex");

export interface MintedToken {
  readonly token: string;
  /** `sha256(token)` as hex: the only form the server stores. */
  readonly tokenHash: string;
  readonly kid: string;
}

/**
 * `lrx1.<kid>.<token_id>.<expires_at as Unix seconds>.<mac>`. Deterministic for a stored row: a
 * replay of the issue call recomputes the same token with the key `kid` of that row (pass the
 * row's kid to `kid`; a new issue passes none and is signed with the active key).
 */
export function mintExecutionToken(keys: TokenKeys, b: TokenBinding, kid?: string): MintedToken {
  checkBinding(b);
  const use = kid ?? keys.activeKid;
  const secret = SECRETS.get(keys)?.get(use);
  if (secret === undefined) throw new TokenKeyError(`no key ${use} is configured`);
  const token = [VERSION, use, b.tokenId, String(b.expiresAtSeconds), mac(secret, use, b)].join(
    ".",
  );
  return { token, tokenHash: sha256Hex(token), kid: use };
}

export interface ParsedToken {
  readonly kid: string;
  readonly tokenId: string;
  readonly expiresAtSeconds: number;
}

/** Only the shape: what a token says about itself proves nothing until `verifyExecutionToken`. */
export function parseExecutionToken(token: string): ParsedToken | null {
  if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH) return null;
  const parts = token.split(".");
  if (parts.length !== 5) return null;
  const [version, kid, tokenId, expires, tag] = parts as [string, string, string, string, string];
  if (version !== VERSION || !KID.test(kid) || !UUID.test(tokenId)) return null;
  if (!SECONDS.test(expires) || !MAC.test(tag)) return null;
  const expiresAtSeconds = Number(expires);
  if (!Number.isSafeInteger(expiresAtSeconds)) return null;
  return { kid, tokenId, expiresAtSeconds };
}

export type TokenVerdict =
  { readonly ok: true; readonly tokenHash: string } | { readonly ok: false };

/**
 * Checks `token` against the row's binding (looked up by the token id in the token, in the tenant
 * of the credential). Every reason to refuse is the same `{ ok: false }`: the caller answers the
 * generic 404 of an unknown action, byte for byte (ADR-007 §2.3). It does not look at the clock:
 * the database clock decides whether the token is still live.
 */
export function verifyExecutionToken(
  keys: TokenKeys,
  token: string,
  b: TokenBinding,
): TokenVerdict {
  const parsed = parseExecutionToken(token);
  if (parsed === null) return { ok: false };
  try {
    checkBinding(b);
  } catch {
    return { ok: false };
  }
  if (parsed.tokenId !== b.tokenId || parsed.expiresAtSeconds !== b.expiresAtSeconds)
    return { ok: false };
  const secret = SECRETS.get(keys)?.get(parsed.kid);
  if (secret === undefined) return { ok: false };
  const expected = Buffer.from(mac(secret, parsed.kid, b));
  const given = Buffer.from(token.slice(token.lastIndexOf(".") + 1));
  // Both are 43 characters: `parseExecutionToken` holds the tag to the shape of a MAC.
  if (!timingSafeEqual(expected, given)) return { ok: false };
  return { ok: true, tokenHash: sha256Hex(token) };
}
