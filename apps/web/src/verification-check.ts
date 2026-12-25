/**
 * The signature of one verification, checked in the browser (ADR-032 §3.6, ADR-018 §6) on the
 * owner's page `/v/<id>`. The SDK's `verifyVerificationReceipt` gets this deployment's keys, the
 * build's issuer and **the page's own id** as the expected `verification_id`: unlike the public
 * page, the owner's page knows which record it asked for, so a JWS of another record is `bad`.
 */
import { verifyVerificationReceipt } from "@levyrail/sdk";
import type { ApiClient } from "./api.js";
import { RECEIPT_KEYS_PATH } from "./receipt-verdict.js";

export type SignatureOutcome =
  | { readonly kind: "valid" | "valid_key_retired" | "bad" | "unchecked" }
  /** A good signature whose payload says something other than the page shows (C7 S1). */
  | { readonly kind: "differs" }
  /** The key's `revoked_at` day from the key set (YYYY-MM-DD), or null when it gives none. */
  | { readonly kind: "key_revoked"; readonly revokedOn: string | null };

/** What the page shows from the API's answer: the signed payload must say the same (rule 6). */
export interface ShownFacts {
  readonly verdict: string | null;
  readonly type: string;
  readonly provider: string;
  readonly since: string;
}

export interface VerificationSignatureApi {
  /** Never rejects: every way it ends is an outcome. */
  checkVerificationSignature: (
    jws: string,
    verificationId: string,
    shown: ShownFacts,
  ) => Promise<SignatureOutcome>;
}

/** A bare https origin, as `receipt-check.ts` asks of the issuer. */
const ORIGIN = /^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/;

/** Results that mean the signature was checked and is not good. */
const BAD = new Set(["malformed", "invalid_signature", "wrong_issuer"]);

const field = (o: unknown, name: string): unknown =>
  typeof o === "object" && o !== null && !Array.isArray(o) && Object.hasOwn(o, name)
    ? (o as Record<string, unknown>)[name]
    : undefined;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/** `revoked_at` of the named key, as a day, from the key set the check used (ADR-018 §5). */
const revokedOn = (jwks: unknown, kid: string | null): string | null => {
  const keys = field(jwks, "keys");
  if (!Array.isArray(keys) || kid === null) return null;
  const key: unknown = (keys as readonly unknown[]).find((k) => field(k, "kid") === kid);
  const at = field(key, "revoked_at");
  return typeof at === "string" && INSTANT.test(at) ? at.slice(0, 10) : null;
};

type Verify = typeof verifyVerificationReceipt;

/**
 * The check of this build, or `undefined` when `VITE_RECEIPT_ISSUER` is not a bare https origin:
 * then no line is shown, and the page never says "checks out" on its own. Read on each call.
 */
export function createVerificationSignatureApi(
  client: ApiClient,
  issuer: unknown = import.meta.env.VITE_RECEIPT_ISSUER,
  verify: Verify = verifyVerificationReceipt,
): VerificationSignatureApi | undefined {
  if (typeof issuer !== "string" || !ORIGIN.test(issuer)) return undefined;
  return {
    checkVerificationSignature: async (jws, verificationId, shown) => {
      try {
        const jwks = await client.request<unknown>("GET", RECEIPT_KEYS_PATH);
        const v = await verify(jws, jwks, {
          expectedIssuer: issuer,
          expectedVerificationId: verificationId,
        });
        if (v.result === "valid" || v.result === "valid_key_retired") {
          // "Checks out" stands beside the verdict and facts the page shows, so it may only be
          // said when the signed payload says the same (C7 S1, hard rule 6).
          const p = v.payload;
          if (
            p?.verdict !== shown.verdict ||
            p.type !== shown.type ||
            p.provider !== shown.provider ||
            p.since !== shown.since
          )
            return { kind: "differs" };
          return { kind: v.result };
        }
        // A revoked key is not a bad signature (C9): it says when trust ended.
        if (v.result === "key_revoked")
          return { kind: "key_revoked", revokedOn: revokedOn(jwks, v.kid) };
        return { kind: BAD.has(v.result) ? "bad" : "unchecked" };
      } catch {
        // No keys, or a verifier that threw: nothing is claimed either way.
        return { kind: "unchecked" };
      }
    },
  };
}

/** The line for each outcome (C9, levyrail-ops #4 8050702378), as the action receipt says it. */
export function signatureWords(o: SignatureOutcome | { readonly kind: "checking" }): string {
  switch (o.kind) {
    case "checking":
      return "Checking the signature…";
    case "valid":
      return "The signature checks out in this browser.";
    case "valid_key_retired":
      return "The signature checks out in this browser, with a key that has since been retired.";
    case "key_revoked":
      return o.revokedOn === null
        ? "Signature no longer trusted: Levyrail revoked this key."
        : `Signature no longer trusted: Levyrail revoked this key on ${o.revokedOn}.`;
    case "bad":
      return "This signature does not check out.";
    case "differs":
      return "The signature checks out, but it is not for what this page shows. Treat this page as not signed.";
    case "unchecked":
      return "The signature could not be checked right now.";
  }
}
