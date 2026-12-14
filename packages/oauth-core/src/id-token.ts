import { createPublicKey, verify as verifySignature } from "node:crypto";
import { OAuthError, isRecord } from "./errors.js";

export interface IdTokenCheck {
  /** The provider's issuers (Google publishes two spellings). */
  issuers: readonly string[];
  /** Our client id. */
  audience: string;
  nonce: string;
  /** The provider's keys, as fetched from its JWKS URI. */
  jwks: unknown;
  now: Date;
}

export interface IdTokenIdentity {
  subject: string;
  /** Only an address the provider says is verified; else null (ADR-011 §2.3). */
  email: string | null;
}

/** Seconds a provider's clock may run ahead of ours. */
const SKEW_SECONDS = 60;
const MAX_TOKEN = 16 * 1024;

const part = (s: string): unknown => {
  try {
    return JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as unknown;
  } catch {
    return null;
  }
};

/**
 * Verifies an OpenID Connect ID token: RS256 only (never `none`, never a symmetric algorithm), the
 * signature against the key the header names, `iss`, `aud`, `exp`, `iat` and `nonce`. Any failure
 * is `oauth_failed`; nothing of the token is returned but the subject and a verified address.
 */
export function verifyIdToken(token: unknown, check: IdTokenCheck): IdTokenIdentity {
  const fail = (): never => {
    throw new OAuthError("oauth_failed");
  };
  if (typeof token !== "string" || token.length > MAX_TOKEN) return fail();
  const parts = token.split(".");
  if (parts.length !== 3) return fail();
  const [h, p, sig] = parts as [string, string, string];
  const header = part(h);
  const claims = part(p);
  if (!isRecord(header) || !isRecord(claims)) return fail();
  if (header.alg !== "RS256" || typeof header.kid !== "string") return fail();

  const keys = isRecord(check.jwks) && Array.isArray(check.jwks.keys) ? check.jwks.keys : [];
  const jwk = keys.find(
    (k): k is Record<string, unknown> =>
      isRecord(k) && k.kid === header.kid && k.kty === "RSA" && (k.use ?? "sig") === "sig",
  );
  if (jwk === undefined) return fail();
  let ok: boolean;
  try {
    const key = createPublicKey({ key: jwk, format: "jwk" });
    ok = verifySignature(
      "RSA-SHA256",
      Buffer.from(`${h}.${p}`),
      key,
      Buffer.from(sig, "base64url"),
    );
  } catch {
    return fail();
  }
  if (!ok) return fail();

  const now = Math.floor(check.now.getTime() / 1000);
  // An invalid Date gives NaN, and every comparison below would then be false (C4-IDTOKEN, #1361).
  if (!Number.isFinite(now)) return fail();
  if (typeof claims.iss !== "string" || !check.issuers.includes(claims.iss)) return fail();
  // `aud` may be a list; then ours must be in it and `azp` must be ours (OpenID Core §3.1.3.7).
  const aud = claims.aud;
  if (Array.isArray(aud)) {
    if (!aud.includes(check.audience) || claims.azp !== check.audience) return fail();
  } else if (aud !== check.audience) return fail();
  if (typeof claims.exp !== "number" || claims.exp <= now) return fail();
  if (typeof claims.iat !== "number" || claims.iat > now + SKEW_SECONDS) return fail();
  if (typeof claims.nonce !== "string" || claims.nonce !== check.nonce) return fail();
  if (typeof claims.sub !== "string" || claims.sub === "" || claims.sub.length > 255) return fail();

  const verified = claims.email_verified === true;
  const email =
    verified && typeof claims.email === "string" && claims.email !== "" ? claims.email : null;
  return { subject: claims.sub, email };
}
