/**
 * How an evidence level reads on a screen (ADR-007 §2.8, hard rule 6). Only `verified` may read
 * as verified, and only when the answer on the screen itself supports it: `holds` is the
 * caller's check that execution SUCCEEDED and the verification is backed by what it carries.
 */
export const NOT_REPORTED = "not reported";

const EVIDENCE: Readonly<Record<string, string>> = {
  verified: "Verified: Levyrail read the result itself and stored the evidence",
  observed: "Observed: Levyrail saw the outcome of its own call; no independent check",
  self_reported: "Self-reported by the customer: not checked by Levyrail",
};

export function evidenceLabel(level: string | null | undefined, holds: boolean): string {
  if (level === undefined) return NOT_REPORTED;
  if (level === null) return "None yet";
  if (level === "verified" && !holds)
    return "Claimed, but this answer does not carry a succeeded execution with passing evidence: treat as unconfirmed";
  return EVIDENCE[level] ?? `${level} (not a level this page knows; treat as unconfirmed)`;
}
