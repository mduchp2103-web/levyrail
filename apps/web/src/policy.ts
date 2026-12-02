/**
 * The policy of the signed-in org (api-spec §4.5, ADR-008 §2.1). Read-only here: publishing a
 * version is a later screen (docs/lev-005/screen-policy.md, PR 2). The shape is the generated
 * `PolicyVersion`, so a path or shape that leaves the OpenAPI document stops this file compiling.
 * Which org is never a parameter: the API takes it from the session (hard rule 2).
 */
import { ApiProblem, type ApiClient } from "./api.js";
import type { components, paths } from "./generated/openapi.js";

export type PolicyVersion = components["schemas"]["PolicyVersion"];
export type PolicyDocument = components["schemas"]["PolicyDocumentRead"];
export type PolicyRule = PolicyDocument["rules"][number];

export interface PolicyApi {
  getPolicy(): Promise<PolicyVersion>;
}

/** A path template that must exist in the OpenAPI document. */
const route = <P extends keyof paths>(path: P): P => path;

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

/** Only what the screen reads: a `null` version, or a document with a list of rules. */
function isPolicyVersion(x: unknown): x is PolicyVersion {
  if (!isObject(x)) return false;
  if (x["version"] === null) return true;
  const doc = x["document"];
  return typeof x["version"] === "number" && isObject(doc) && Array.isArray(doc["rules"]);
}

export function createPolicyApi(client: ApiClient): PolicyApi {
  return {
    // A 200 that is not the documented shape is an unreadable answer, never a blank page.
    getPolicy: async () => {
      const answer = await client.request<unknown>("GET", route("/v1/policy"));
      if (!isPolicyVersion(answer)) throw new ApiProblem({ status: 200, code: "invalid_response" });
      return answer;
    },
  };
}
