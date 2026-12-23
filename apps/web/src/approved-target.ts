import { describeTarget, targetKnown } from "./levyrail-api.js";
import type { ActionReceipt } from "./levyrail-api.js";

/**
 * The target an approved `levyrail.action.v1` snapshot names (ADR-006 §2.8): its host and URL,
 * both strings, or nothing. Erased content (`null`) names nothing.
 */
function snapshotTarget(content: unknown): { host: string; url: string } | null {
  if (typeof content !== "object" || content === null) return null;
  const c: Record<string, unknown> = { ...content };
  if (c["schema"] !== "levyrail.action.v1") return null;
  const t = c["target"];
  if (typeof t !== "object" || t === null) return null;
  const { host, url }: Record<string, unknown> = { ...t };
  return typeof host === "string" && host !== "" && typeof url === "string" && url !== ""
    ? { host, url }
    : null;
}

/**
 * The rows that describe an action's target, on its page and on its receipt. A generic target
 * that names nothing itself (a connector action, e.g. Notion: the API sends `{ kind: "generic" }`)
 * shows the host and URL of the approved snapshot the same answer carries, labelled "Target (as
 * approved)", or "Target (as proposed)" while the action is not approved (`approved` false);
 * "not reported" only when neither names one. Any other target as described.
 */
export function targetRows(
  target: ActionReceipt["target"],
  content: unknown,
  approved = true,
): readonly (readonly [string, string])[] {
  const label = approved ? "Target (as approved)" : "Target (as proposed)";
  const named = snapshotTarget(content);
  return targetKnown(target) &&
    target.kind === "generic" &&
    target.host === undefined &&
    target.url === undefined &&
    named !== null
    ? describeTarget({ kind: "generic", ...named }).map(
        ([l, text]) => [l === "Target" ? label : l, text] as const,
      )
    : describeTarget(target);
}
