/**
 * Customers' second step at sign-in, an authenticator app (ADR-041, draft #2853; Proposed). The
 * routes are `planned` until C3's contract lands, so the screens take this interface and the tests
 * give them a fake. Nothing here holds a secret beyond the screen that shows it once.
 */

/** `GET /v1/auth/second-step` (ADR-041 §2.3): nothing of any secret. */
export interface SecondStepStatus {
  readonly enabled: boolean;
  readonly recovery_codes_left: number;
}

/** `POST /v1/auth/second-step/setup`: the pending secret and its `otpauth://` address, once. */
export interface SecondStepSetup {
  readonly secret: string;
  readonly otpauth_url: string;
}

/** The new set of recovery codes, shown once (ADR-041 §2.5). */
export interface RecoveryCodes {
  readonly recovery_codes: readonly string[];
}

/** The settings side (a session). Each call that changes something takes a current code. */
export interface SecondStepApi {
  status(): Promise<SecondStepStatus>;
  setup(code?: string): Promise<SecondStepSetup>;
  confirm(code: string): Promise<RecoveryCodes>;
  disable(code: string): Promise<void>;
  newRecoveryCodes(code: string): Promise<RecoveryCodes>;
}

/**
 * The account requires the step and the person has none (ADR-041 §2.7): `setup` and `confirm`
 * with a setup ticket instead of a session; the session is made when `confirm` succeeds.
 */
export interface SecondStepEnrolApi {
  setup(ticket: string): Promise<SecondStepSetup>;
  confirm(ticket: string, code: string): Promise<RecoveryCodes>;
}

/** The sign-in side: no session yet, the ticket (memory only) and its cookie are the credential. */
export interface SecondStepSignInApi {
  verify(ticket: string, code: string): Promise<void>;
}

const BASE32 = /^[A-Z2-7]+$/;

/**
 * What the person typed, as the API wants it: six digits (an app code) or twelve base 32
 * characters (a recovery code, ADR-041 §2.5), with spaces and dashes taken out and letters upper
 * cased. Anything else is null, and the form says so before any request.
 */
export function readCode(raw: string): { kind: "app" | "recovery"; code: string } | null {
  const plain = raw.replace(/[\s-]/g, "");
  if (/^\d{6}$/.test(plain)) return { kind: "app", code: plain };
  // Base 32 has no 0, 1 or 8: in a recovery code they are the letters they look like (ADR-041
  // §2.4 point 5).
  const upper = plain.toUpperCase().replace(/0/g, "O").replace(/1/g, "I").replace(/8/g, "B");
  if (upper.length === 12 && BASE32.test(upper)) return { kind: "recovery", code: upper };
  return null;
}

/** A secret or a recovery code in groups of four, for reading and typing by hand. */
export function inFours(text: string): string {
  return (text.match(/.{1,4}/g) ?? []).join(" ");
}

/** An `otpauth://totp/` address only (ADR-041 §2.3): anything else draws no code. */
export function isTotpAddress(url: string): boolean {
  return url.startsWith("otpauth://totp/");
}
