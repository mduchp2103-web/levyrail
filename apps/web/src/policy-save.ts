/**
 * Saving a policy with `PUT /v1/policy` (ADR-026 §2.5): a publish that names the version it was
 * made from. The route is C1's and not on main yet, so the screen takes the save as an argument;
 * the helpers here are the parts of §2.5 the screen decides on its own: what goes away, and
 * whether an unknown outcome was this save.
 */
import { canonicalBytes } from "@levyrail/sdk";
import type { PolicyVersion, PublishedPolicy } from "./policy.js";

/** One request, never resent (hard rule 5). `ifVersion` is the version the review was read from. */
export interface PolicySaveApi {
  putPolicy(ifVersion: number | null, document: unknown): Promise<PublishedPolicy>;
}

/** The plain-language reading of ADR-025 (`describePolicy`, C3): its output, as parts. */
export interface PolicyTextPart {
  readonly kind: "text" | "code" | "amount" | "effect";
  readonly value: string;
}
export type PolicyLine = readonly PolicyTextPart[];
export type PolicyText =
  | { readonly kind: "no_policy"; readonly line: PolicyLine }
  | {
      readonly kind: "policy";
      readonly summary: PolicyLine;
      readonly rules: readonly {
        readonly id: string;
        readonly sentence: PolicyLine;
        readonly notes: readonly PolicyLine[];
      }[];
      readonly default: PolicyLine;
    };
export type Describe = (document: unknown) => PolicyText;

const ruleIds = (document: unknown): string[] => {
  const rules =
    typeof document === "object" && document !== null
      ? (document as { rules?: unknown }).rules
      : undefined;
  return Array.isArray(rules)
    ? rules.flatMap((r: unknown) =>
        typeof r === "object" && r !== null && typeof (r as { id?: unknown }).id === "string"
          ? [(r as { id: string }).id]
          : [],
      )
    : [];
};

/**
 * The ids of the current version's rules that the new document does not have (ADR-026 §2.4 step
 * 2). The whole document is replaced, so a rule whose id comes back is still a new rule; the list
 * names only ids that disappear.
 */
export function rulesThatGoAway(current: PolicyVersion, next: unknown): string[] {
  if (current.version === null) return [];
  const kept = new Set(ruleIds(next));
  return ruleIds(current.document).filter((id) => !kept.has(id));
}

/** `document_hash` as the server computes it: SHA-256 of the JCS form, in lower-case hex. */
export async function documentHash(document: unknown): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(canonicalBytes(document)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * After an unknown outcome, whether the policy read back is this save (ADR-026 §2.5, AC-S6): the
 * version sent plus one (`null` counts as 0) **and** the hash of the document sent. Anything else
 * is "not saved, or another change came after".
 */
export function isThisSave(read: PolicyVersion, ifVersion: number | null, hash: string): boolean {
  return (
    read.version !== null && read.version === (ifVersion ?? 0) + 1 && read.document_hash === hash
  );
}
