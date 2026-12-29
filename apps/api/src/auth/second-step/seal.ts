// The seal of a customer's second step (ADR-041 §2.5, §3): AES-256-GCM with the key of
// LEVYRAIL_CONNECTOR_SECRET_KEY, under purpose labels of its own. The person id (and a recovery code's
// number) is the additional authenticated data, so a row copied to another person does not open.
// One packed value: nonce (12 bytes), ciphertext, tag (16 bytes).
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { ConnectorKey } from "@levyrail/db";

const NONCE = 12;
const TAG = 16;

/** What a value is sealed as. The pending and the active secret are one kind: `confirm` moves the bytes. */
export type SealedAs = { readonly secret: true } | { readonly recoveryN: number };

const aad = (personId: string, as: SealedAs): Buffer =>
  Buffer.from(
    "secret" in as
      ? `levyrail:second-step-secret:v1|${personId.toLowerCase()}`
      : `levyrail:second-step-recovery:v1|${personId.toLowerCase()}|${String(as.recoveryN)}`,
    "utf8",
  );

export function sealSecondStep(
  key: ConnectorKey,
  personId: string,
  as: SealedAs,
  plain: string,
): Buffer {
  const nonce = randomBytes(NONCE);
  const c = createCipheriv("aes-256-gcm", key.key, nonce);
  c.setAAD(aad(personId, as));
  return Buffer.concat([nonce, c.update(plain, "utf8"), c.final(), c.getAuthTag()]);
}

/** The ten recovery codes, each sealed with its number (1 to 10). */
export const sealedCodes = (
  key: ConnectorKey,
  personId: string,
  codes: readonly string[],
): Buffer[] => codes.map((code, i) => sealSecondStep(key, personId, { recoveryN: i + 1 }, code));

/** The plain text, or null: another key id, person, number or purpose, or changed bytes. Never throws. */
export function openSecondStep(
  key: ConnectorKey,
  personId: string,
  as: SealedAs,
  sealed: { readonly bytes: Buffer; readonly keyId: string },
): string | null {
  const { bytes, keyId } = sealed;
  if (keyId !== key.id || bytes.length <= NONCE + TAG) return null;
  try {
    const d = createDecipheriv("aes-256-gcm", key.key, bytes.subarray(0, NONCE));
    d.setAAD(aad(personId, as));
    d.setAuthTag(bytes.subarray(bytes.length - TAG));
    return Buffer.concat([d.update(bytes.subarray(NONCE, bytes.length - TAG)), d.final()]).toString(
      "utf8",
    );
  } catch {
    return null;
  }
}
