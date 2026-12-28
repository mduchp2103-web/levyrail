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

export type PublishedPolicy = components["schemas"]["PublishPolicyResponse"];

/**
 * Publishing is **not idempotent** (api-spec §1.6): a resend makes another version. So this is one
 * request and never retried here; a caller that does not get a clear refusal must read the policy
 * before it sends anything again (docs/lev-005/screen-policy.md, PR 2).
 */
export interface PolicyPublishApi {
  /**
   * `ifVersion` is the version the document was made from (`null` for no policy): the server
   * refuses with `409 policy_version_conflict` when another version is active (R10-F3). The screen
   * always names it; a caller that leaves it out publishes on top of whatever is there.
   */
  publishPolicy(document: unknown, ifVersion?: number | null): Promise<PublishedPolicy>;
}

/** A path template that must exist in the OpenAPI document. */
const route = <P extends keyof paths>(path: P): P => path;

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

const strings = (x: unknown): boolean => Array.isArray(x) && x.every((v) => typeof v === "string");
const absentOr = (x: unknown, ok: (v: Record<string, unknown>) => boolean): boolean =>
  x === undefined || (isObject(x) && ok(x));
const EFFECTS = new Set(["ALLOW", "DENY", "REQUIRE_APPROVAL"]);

/** What `Rule` reads from a `when`; unknown extra keys are allowed (they are listed, not read). */
function isWhen(when: Record<string, unknown>): boolean {
  const { action_type: types, estimated_cost: cost, target, time_utc: window } = when;
  return (
    (types === undefined || strings(types)) &&
    absentOr(
      cost,
      (c) =>
        typeof c["currency"] === "string" &&
        optionalText(c["lte_micros"]) &&
        optionalText(c["gte_micros"]),
    ) &&
    absentOr(
      target,
      (t) =>
        (t["hosts"] === undefined || strings(t["hosts"])) &&
        (t["url_prefixes"] === undefined || strings(t["url_prefixes"])),
    ) &&
    absentOr(
      window,
      (w) => strings(w["days"]) && typeof w["from"] === "string" && typeof w["to"] === "string",
    )
  );
}
const optionalText = (x: unknown): boolean => x === undefined || typeof x === "string";

/** Only what the screen reads: a `null` version, or a document whose rules it can draw. */
function isPolicyVersion(x: unknown): x is PolicyVersion {
  if (!isObject(x)) return false;
  if (x["version"] === null) return true;
  const doc = x["document"];
  return (
    typeof x["version"] === "number" &&
    isObject(doc) &&
    Array.isArray(doc["rules"]) &&
    doc["rules"].every(
      (r: unknown) =>
        isObject(r) &&
        typeof r["id"] === "string" &&
        typeof r["effect"] === "string" &&
        EFFECTS.has(r["effect"]) &&
        absentOr(r["when"], isWhen),
    )
  );
}

export function createPolicyApi(client: ApiClient): PolicyApi & PolicyPublishApi {
  return {
    // A 200 that is not the documented shape is an unreadable answer, never a blank page.
    getPolicy: async () => {
      const answer = await client.request<unknown>("GET", route("/v1/policy"));
      if (!isPolicyVersion(answer)) throw new ApiProblem({ status: 200, code: "invalid_response" });
      return answer;
    },
    publishPolicy: async (document, ifVersion) => {
      const answer =
        ifVersion === undefined
          ? await client.request<unknown>("POST", route("/v1/policy/versions"), { document })
          : await client.request<unknown>("PUT", route("/v1/policy"), {
              if_version: ifVersion,
              document,
            });
      return readPublished(answer);
    },
  };
}

/** A 2xx the page cannot read says nothing about whether it was published: an unknown outcome. */
function readPublished(answer: unknown): PublishedPolicy {
  if (
    !isObject(answer) ||
    typeof answer["version"] !== "number" ||
    typeof answer["document_hash"] !== "string" ||
    typeof answer["created_at"] !== "string"
  )
    throw new ApiProblem({ status: 200, code: "invalid_response" });
  return answer as PublishedPolicy;
}

/**
 * `PUT /v1/policy` (ADR-026 §2.5, spec §4.5b): a publish that names the version it was made from.
 * One request, never resent (hard rule 5); `409 policy_version_conflict` and every other refusal
 * reach the screen as given. The org is the session's (hard rule 2).
 */
export function createPolicySaveApi(client: ApiClient): {
  putPolicy(ifVersion: number | null, document: unknown): Promise<PublishedPolicy>;
} {
  return {
    putPolicy: async (ifVersion, document) =>
      readPublished(
        await client.request<unknown>("PUT", route("/v1/policy"), {
          if_version: ifVersion,
          document,
        }),
      ),
  };
}
