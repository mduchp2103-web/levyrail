/**
 * The signature of one verification, checked in the browser (ADR-032 §3.6, ADR-018 §6) on the
 * owner's page `/v/<id>`. The SDK's `verifyVerificationReceipt` gets this deployment's keys, the
 * build's issuer and **the page's own id** as the expected `verification_id`: unlike the public
 * page, the owner's page knows which record it asked for, so a JWS of another record is `bad`.
 */
import { verifyVerificationReceipt } from "@levyrail/sdk";
import type { ApiClient } from "./api.js";
import { RECEIPT_KEYS_PATH } from "./receipt-verdict.js";

export type SignatureOutcome = "valid" | "valid_key_retired" | "bad" | "unchecked";

export interface VerificationSignatureApi {
  /** Never rejects: every way it ends is an outcome. */
  checkVerificationSignature: (jws: string, verificationId: string) => Promise<SignatureOutcome>;
}

/** A bare https origin, as `receipt-check.ts` asks of the issuer. */
const ORIGIN = /^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/;

/** Results that mean the signature was checked and is not good. */
const BAD = new Set(["malformed", "invalid_signature", "wrong_issuer", "key_revoked"]);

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
    checkVerificationSignature: async (jws, verificationId) => {
      try {
        const jwks = await client.request<unknown>("GET", RECEIPT_KEYS_PATH);
        const v = await verify(jws, jwks, {
          expectedIssuer: issuer,
          expectedVerificationId: verificationId,
        });
        if (v.result === "valid" || v.result === "valid_key_retired") return v.result;
        return BAD.has(v.result) ? "bad" : "unchecked";
      } catch {
        // No keys, or a verifier that threw: nothing is claimed either way.
        return "unchecked";
      }
    },
  };
}

/** The line for each outcome. Placeholders until C9 gives the words. */
export const SIGNATURE_WORDS: Readonly<Record<SignatureOutcome | "checking", string>> = {
  checking: "Checking the signature…",
  valid: "The signature checks out in this browser.",
  valid_key_retired:
    "The signature checks out in this browser, with a key that has since been retired.",
  bad: "The signature does not check out.",
  unchecked: "The signature could not be checked right now.",
};
