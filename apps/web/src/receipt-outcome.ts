/**
 * Web v3, the receipt's verdict (C12's receipt.html item 1): one word of round 3 (parts.tsx
 * VERDICT) and the sentence of its evidence (evidence.ts, C9's words). Verified only when the
 * stored evidence holds (hard rule 6). A state with no round 3 word gets no verdict: the page then
 * shows its axes as before, and no word is invented.
 */
import { evidenceLabel, verifiedHolds } from "./evidence.js";
import { VERDICT } from "./v3/parts.js";

export interface OutcomeInput {
  authorization: string;
  execution: string;
  verification: string;
  results: readonly { readonly result: string; readonly evidence: unknown }[];
  level: string | null | undefined;
  erasedAt: string | null;
}

export type OutcomeKey =
  "verified" | "observed" | "self_reported" | "unknown" | "waiting" | "rejected" | "not_run";

export function receiptOutcome(
  r: OutcomeInput,
): { key: OutcomeKey; sentence: string | null } | null {
  const bare = (key: OutcomeKey) => ({ key, sentence: null });
  if (r.authorization === "PENDING") return bare("waiting");
  if (r.authorization === "REJECTED" || r.authorization === "DENIED") return bare("rejected");
  if (r.authorization !== "AUTHORIZED") return null;
  if (r.execution === "NOT_STARTED" || r.execution === "QUEUED") return bare("not_run");
  if (r.execution === "UNKNOWN") return bare("unknown");
  if (r.execution !== "SUCCEEDED") return null;
  // Levyrail's own read found something else (C7 8109903911): no headline word fits, and
  // "Observed" would hide the failure. The axes below say it, as for any state without a word.
  if (r.verification === "FAILED") return null;
  const holds = verifiedHolds(r.execution, r.verification, r.results, r.erasedAt);
  const key: OutcomeKey =
    r.level === "verified" && holds
      ? "verified"
      : r.level === "observed"
        ? "observed"
        : r.level === "self_reported"
          ? "self_reported"
          : "unknown";
  if (key === "unknown") return bare(key);
  // The evidence sentence without its leading word, which the status already says.
  const label = evidenceLabel(r.level, holds);
  const word = VERDICT[key]?.word ?? "";
  const rest = label.startsWith(word) ? label.slice(word.length).replace(/^:?\s+/, "") : label;
  return { key, sentence: rest };
}
