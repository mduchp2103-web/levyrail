import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
} from "node:crypto";

/** The key-encryption key. Comes from LEVYRAIL_PII_KEK (KMS in a later brief); never committed. */
export interface Kek {
  readonly id: string;
  readonly key: Buffer;
}

export class PiiKeyError extends Error {
  override readonly name = "PiiKeyError";
}

/** Reads LEVYRAIL_PII_KEK: 32 bytes, base64. The id is a fingerprint, so a wrong key is detected. */
export function kekFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): Kek {
  const raw = env.LEVYRAIL_PII_KEK;
  if (raw === undefined || raw === "") throw new PiiKeyError("LEVYRAIL_PII_KEK is not set");
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32) throw new PiiKeyError("LEVYRAIL_PII_KEK must be 32 bytes, base64-encoded");
  return kekFromBytes(key);
}

export function kekFromBytes(key: Buffer): Kek {
  if (key.length !== 32) throw new PiiKeyError("a KEK is 32 bytes");
  const id = `kek-${createHash("sha256").update("levyrail-kek-id").update(key).digest("hex").slice(0, 16)}`;
  return { id, key };
}

const seal = (key: Buffer, plain: Buffer, aad: string): { nonce: Buffer; sealed: Buffer } => {
  const nonce = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, nonce);
  c.setAAD(Buffer.from(aad, "utf8"));
  const sealed = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
  return { nonce, sealed };
};

const open = (key: Buffer, nonce: Buffer, sealed: Buffer, aad: string): Buffer => {
  const d = createDecipheriv("aes-256-gcm", key, nonce);
  d.setAAD(Buffer.from(aad, "utf8"));
  d.setAuthTag(sealed.subarray(sealed.length - 16));
  return Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]);
};

/** New random data key for one subject, wrapped as nonce ‖ ciphertext ‖ tag. */
export function newWrappedDek(kek: Kek, aad: string): Buffer {
  const { nonce, sealed } = seal(kek.key, randomBytes(32), aad);
  return Buffer.concat([nonce, sealed]);
}

export function unwrapDek(kek: Kek, kekId: string, wrapped: Buffer, aad: string): Buffer {
  if (kekId !== kek.id) {
    throw new PiiKeyError(
      `this subject's key was wrapped with ${kekId}, but the configured KEK is ${kek.id}`,
    );
  }
  try {
    return open(kek.key, wrapped.subarray(0, 12), wrapped.subarray(12), aad);
  } catch {
    throw new PiiKeyError("the subject's data key cannot be unwrapped with the configured KEK");
  }
}

export const encryptValue = (dek: Buffer, plain: string, aad: string) =>
  seal(dek, Buffer.from(plain, "utf8"), aad);

export const decryptValue = (dek: Buffer, nonce: Buffer, sealed: Buffer, aad: string): string =>
  open(dek, nonce, sealed, aad).toString("utf8");

/**
 * Token to look a value up without storing it: HMAC-SHA256 under a key that is per org
 * (derived from the KEK with HKDF, salt = org id). The same value in two orgs gives two tokens.
 */
export function piiLookupToken(kek: Kek, orgId: string, value: string): string {
  const orgKey = Buffer.from(
    hkdfSync("sha256", kek.key, Buffer.from(orgId, "utf8"), "levyrail-pii-lookup", 32),
  );
  return createHmac("sha256", orgKey).update(value, "utf8").digest("hex");
}
