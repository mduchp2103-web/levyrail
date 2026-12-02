/**
 * The policy of the signed-in org (api-spec §4.5, ADR-008 §2.1). Read-only here: publishing a
 * version is a later screen (docs/lev-005/screen-policy.md, PR 2). The shape is the generated
 * `PolicyVersion`, so a path or shape that leaves the OpenAPI document stops this file compiling.
 * Which org is never a parameter: the API takes it from the session (hard rule 2).
 */
import type { ApiClient } from "./api.js";
import type { components, paths } from "./generated/openapi.js";

export type PolicyVersion = components["schemas"]["PolicyVersion"];
export type PolicyDocument = components["schemas"]["PolicyDocumentRead"];
export type PolicyRule = PolicyDocument["rules"][number];

export interface PolicyApi {
  getPolicy(): Promise<PolicyVersion>;
}

/** A path template that must exist in the OpenAPI document. */
const route = <P extends keyof paths>(path: P): P => path;

export function createPolicyApi(client: ApiClient): PolicyApi {
  return { getPolicy: () => client.request("GET", route("/v1/policy")) };
}
