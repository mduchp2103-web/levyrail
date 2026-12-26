/**
 * How an evidence level reads on a screen (ADR-007 §2.8, hard rule 6). Only `verified` may read
 * as verified, and only when the answer on the screen itself supports it: `holds` is the
 * caller's check that execution SUCCEEDED and the verification is backed by what it carries.
 */
export const NOT_REPORTED = "not reported";

const EVIDENCE: Readonly<Record<string, string>> = {
  // R4-3 (ADR-006 A1 item 5, C9's words): a same-host read finds the declared content; it does
  // not prove that this request made it. "Observed" may come from a reconcile read too.
  verified:
    "Verified: Levyrail read the target itself, found what was declared, and stored the evidence",
  observed:
    "Observed: Levyrail saw a sign of the outcome (the answer to its own call, or a read of the target); not an independent check",
  self_reported: "Self-reported by the customer: not checked by Levyrail",
};

export function evidenceLabel(level: string | null | undefined, holds: boolean): string {
  if (level === undefined) return NOT_REPORTED;
  if (level === null) return "None yet";
  if (level === "verified" && !holds)
    return "Claimed, but this answer does not carry a succeeded execution with passing evidence: treat as unconfirmed";
  return EVIDENCE[level] ?? `${level} (not a level this page knows; treat as unconfirmed)`;
}

/**
 * Whether "verified" holds for what a screen has loaded (hard rule 6): the execution succeeded,
 * the verification says VERIFIED, and the receipt carries results that all pass. Used by every
 * screen, so the action page and the receipt page cannot disagree about the same action.
 */
export function verifiedHolds(
  execution: string,
  verification: string,
  results: readonly Result[],
  erasedAt?: string | null,
): boolean {
  return execution === "SUCCEEDED" && verification === "VERIFIED" && evidenced(results, erasedAt);
}

type Result = { readonly result: string; readonly evidence: unknown };

/**
 * When the receipt says its content was erased (ADR-010 §2.5): `erased_at` is a non-empty string
 * AND `snapshot.content` is `null`. The answer is not validated against a schema, so anything else
 * (a number, an object, an empty string, a time with the content still there) is "not erased", and
 * every screen decides "erased" through this one function.
 */
export function erasedAtOf(snapshot: { content?: unknown; erased_at?: unknown }): string | null {
  const at = snapshot.erased_at;
  return typeof at === "string" && at !== "" && snapshot.content === null ? at : null;
}

/** An evidence object that holds at least one field; `{}`, an array or a scalar holds nothing. */
function holdsSomething(evidence: unknown): boolean {
  return (
    typeof evidence === "object" &&
    evidence !== null &&
    !Array.isArray(evidence) &&
    Object.keys(evidence).length > 0
  );
}

/**
 * The receipt carries results, every one of them passes and every one carries the evidence it
 * stored. A "pass" with no evidence object behind it is a claim, not evidence.
 *
 * The one exception is ADR-010 §2.5: when the receipt says the content was erased (`erased_at` is
 * a time), a `null` evidence means "erased afterwards", the documented exception to rule 6. Without
 * that time, `null` is no evidence. A failing result never passes through erasure.
 */
export function evidenced(results: readonly Result[], erasedAt?: string | null): boolean {
  const erased = typeof erasedAt === "string" && erasedAt !== "";
  return (
    results.length > 0 &&
    results.every(
      (r) => r.result === "pass" && (holdsSomething(r.evidence) || (erased && r.evidence === null)),
    )
  );
}

/**
 * How the verification axis reads (hard rule 6): VERIFIED needs passing stored evidence behind it;
 * a VERIFIED without it is UNKNOWN. Both the action page and the receipt page use this one rule.
 */
export function verificationLabel(
  status: string,
  results: readonly Result[],
  erasedAt?: string | null,
): string {
  return status === "VERIFIED" && !evidenced(results, erasedAt)
    ? "UNKNOWN (the receipt says VERIFIED but does not carry passing evidence for every check)"
    : status;
}

/** An execution mode as it reads on a screen: only the two modes of api-spec §4.9 are known. */
export function modeLabel(mode: string | undefined): string {
  if (mode === undefined) return NOT_REPORTED;
  return mode === "managed" || mode === "delegated" ? mode : `${mode} (not a mode this page knows)`;
}

/** The approver as a person reads it; V1 may carry no display name (api-spec §4.9). */
export function approverLabel(displayName: string | null | undefined): string {
  return displayName === null || displayName === undefined || displayName.trim() === ""
    ? "an approver whose name is not on record"
    : displayName;
}
