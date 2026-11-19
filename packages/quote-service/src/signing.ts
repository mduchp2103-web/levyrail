import { type JWK, calculateJwkThumbprint, exportJWK, generateKeyPair, importJWK } from "jose";
import type { SigningKey } from "./ports.js";

export const SIGNING_JWK_ENV = "LEVYRAIL_QUOTE_SIGNING_JWK";

async function fromPrivateJwk(jwk: JWK): Promise<SigningKey> {
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.d !== "string") {
    throw new RangeError("quote signing key must be an Ed25519 private JWK (kty OKP, crv Ed25519)");
  }
  const pub: JWK = { ...jwk };
  delete pub.d;
  const kid = jwk.kid ?? (await calculateJwkThumbprint(pub));
  const privateKey = await importJWK({ ...jwk, alg: "Ed25519" }, "Ed25519");
  if (!("type" in privateKey)) throw new RangeError("quote signing key could not be imported");
  return { kid, privateKey, jwks: { keys: [{ ...pub, kid, alg: "Ed25519", use: "sig" }] } };
}

/** Reads the Ed25519 private JWK (JSON) from `LEVYRAIL_QUOTE_SIGNING_JWK`. Never committed. */
export async function signingKeyFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<SigningKey> {
  const raw = env[SIGNING_JWK_ENV];
  if (raw === undefined || raw === "") throw new Error(`${SIGNING_JWK_ENV} is not set`);
  let jwk: JWK;
  try {
    jwk = JSON.parse(raw) as JWK;
  } catch {
    throw new RangeError(`${SIGNING_JWK_ENV} is not JSON`);
  }
  return fromPrivateJwk(jwk);
}

/** A fresh key, for tests and local runs only. */
export async function generateSigningKey(): Promise<SigningKey> {
  const { privateKey } = await generateKeyPair("Ed25519", { extractable: true });
  return fromPrivateJwk(await exportJWK(privateKey));
}
