/**
 * The policy preview (docs/api-spec-v1.md §4.5a; docs/debut/f5-sandbox-replay-spec.md §2, §4): what
 * a draft policy would have decided for the org's own recent actions. A read: one request, nothing
 * written. Which org is never a parameter: the session decides (hard rule 2). The shape is the
 * generated `PolicyPreviewResponse`; a 200 that is not that shape is an unreadable answer.
 */
import { ApiProblem, type ApiClient } from "./api.js";
import type { components, paths } from "./generated/openapi.js";

/** The plain-language preview of a draft policy (IA v2: a tab of Policies). */
export const PREVIEW_PATH = "/policies/preview";
export type PolicyPreview = components["schemas"]["PolicyPreviewResponse"];
export type PreviewRow = PolicyPreview["data"][number];
export type PreviewPeriod = 7 | 30;

export interface PolicyPreviewApi {
  previewPolicy(document: unknown, periodDays: PreviewPeriod): Promise<PolicyPreview>;
}

/** A path template that must exist in the OpenAPI document. */
const route = <P extends keyof paths>(path: P): P => path;

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

const DECISIONS = new Set(["ALLOW", "DENY", "REQUIRE_APPROVAL"]);
const isDecision = (x: unknown): boolean => typeof x === "string" && DECISIONS.has(x);
const isDraftDecision = (x: unknown): boolean => x === "unreadable" || isDecision(x);

function isPreview(x: unknown): x is PolicyPreview {
  if (!isObject(x)) return false;
  const { data, totals, require_approval_net: net, more } = x;
  return (
    Array.isArray(data) &&
    data.every(
      (r: unknown) =>
        isObject(r) &&
        typeof r["action_id"] === "string" &&
        typeof r["type"] === "string" &&
        typeof r["created_at"] === "string" &&
        (r["sandbox"] === undefined || typeof r["sandbox"] === "boolean") &&
        isDecision(r["decision_then"]) &&
        isDraftDecision(r["decision_draft"]) &&
        Array.isArray(r["matched_rule_ids"]) &&
        r["matched_rule_ids"].every((id: unknown) => typeof id === "string"),
    ) &&
    Array.isArray(totals) &&
    totals.every(
      (t: unknown) =>
        isObject(t) &&
        isDecision(t["then"]) &&
        isDraftDecision(t["draft"]) &&
        typeof t["count"] === "number" &&
        Number.isInteger(t["count"]),
    ) &&
    typeof net === "number" &&
    Number.isInteger(net) &&
    typeof more === "boolean"
  );
}

export function createPolicyPreviewApi(client: ApiClient): PolicyPreviewApi {
  return {
    previewPolicy: async (document, periodDays) => {
      const answer = await client.request<unknown>("POST", route("/v1/policy/preview"), {
        document,
        period_days: periodDays,
      });
      if (!isPreview(answer)) throw new ApiProblem({ status: 200, code: "invalid_response" });
      return answer;
    },
  };
}
