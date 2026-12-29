// What `setup` and `confirm` show once (ADR-041 §2.3, §2.5): the secret, its otpauth address and the
// recovery codes. Pure but for the random bytes.
import { randomBytes } from "node:crypto";
import type { RuntimeEnv } from "@levyrail/contracts";
import { base32Encode } from "../totp.js";

export const RECOVERY_CODES = 10;

/** 160 random bits, base 32: 32 characters. */
export const newTotpSecret = (): string => base32Encode(randomBytes(20));

/** The name an authenticator app shows: plain on production, with the environment elsewhere (§2.3). */
export const secondStepIssuer = (env: RuntimeEnv | undefined): string =>
  env === "production" ? "Levyrail" : `Levyrail (${env ?? "development"})`;

/** The address the page draws as a QR. It names no person: the label is the environment's (§2.3). */
export function otpauthUrl(issuer: string, secret: string): string {
  const name = encodeURIComponent(issuer);
  return `otpauth://totp/${name}?secret=${secret}&issuer=${name}&algorithm=SHA1&digits=6&period=30`;
}

/** Ten distinct codes of 60 random bits: 12 characters of base 32, without dashes. */
export function newRecoveryCodes(): string[] {
  const codes = new Set<string>();
  while (codes.size < RECOVERY_CODES) codes.add(base32Encode(randomBytes(8)).slice(0, 12));
  return [...codes];
}

/** As the person reads it: `XXXX-XXXX-XXXX`. */
export const shownRecoveryCode = (code: string): string =>
  `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}`;
