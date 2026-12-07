import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const b64url = (b: Buffer): string => b.toString("base64url");
export const sha256Hex = (s: string): string =>
  createHash("sha256").update(s, "utf8").digest("hex");

/** 32 random bytes, base64url (43 characters): a `state`, a `nonce` or a browser binding. */
export const randomToken = (): string => b64url(randomBytes(32));

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** True for exactly the form `randomToken` makes; anything else never reaches a hash or a query. */
export const isToken = (v: unknown): v is string => typeof v === "string" && TOKEN.test(v);

/**
 * A new flow's `state` and what the database stores of it (ADR-011 §2.1): only the SHA-256, as for
 * a magic-link token.
 */
export function newState(): { state: string; stateHash: string } {
  const state = randomToken();
  return { state, stateHash: sha256Hex(state) };
}

/** Constant time, and false for anything that is not a token: the binding cookie against `state`. */
export function sameToken(a: unknown, b: unknown): boolean {
  if (!isToken(a) || !isToken(b)) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/**
 * The PKCE verifier of a flow (RFC 7636): derived from the state with a server secret, so it is
 * never stored and the database holds nothing that completes a flow.
 */
export function pkceVerifier(secret: string, state: string): string {
  if (secret.length < 32) throw new Error("oauth: the secret is too short");
  if (!isToken(state)) throw new Error("oauth: not a state");
  return b64url(createHmac("sha256", secret).update(`oauth-pkce:${state}`).digest());
}

/** `code_challenge` for `code_challenge_method=S256`. */
export const pkceChallenge = (verifier: string): string =>
  b64url(createHash("sha256").update(verifier, "ascii").digest());

/**
 * The `nonce` of an OpenID flow, derived like the verifier (another label), so it is not stored
 * either: the callback recomputes it from the state and compares it with the ID token's.
 */
export function flowNonce(secret: string, state: string): string {
  if (secret.length < 32) throw new Error("oauth: the secret is too short");
  if (!isToken(state)) throw new Error("oauth: not a state");
  return b64url(createHmac("sha256", secret).update(`oauth-nonce:${state}`).digest());
}
