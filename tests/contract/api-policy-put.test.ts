// ADR-026 §2.5 (docs/api-spec-v1.md §4.5b): `PUT /v1/policy`, a publish that names the version it
// was made from, and its `409 policy_version_conflict`. `implemented`: C1's route serves it. The
// request is closed and both members are required; the frozen `POST /v1/policy/versions` is left
// as it was.
import { PROBLEMS } from "../../packages/contracts/src/problem.js";
import { PublishPolicyRequest, PutPolicyRequest } from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";
import { loadDoc, loadSpec, specTable } from "./doc.js";

const ID = "01900000-0000-7000-8000-000000000000";
const document = { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules: [] };
const ok = (value: unknown) => PutPolicyRequest.safeParse(value).success;

type Responses = Record<string, { description?: string }>;
type Op = { responses: Responses } & Record<string, unknown>;
const op = (path: string, method: string) =>
  (loadDoc().paths[path] as Record<string, Op> | undefined)?.[method];

describe("PutPolicyRequest (ADR-026 §2.5, AC-V6)", () => {
  it("accepts a version the save was made from, and null for an org with no policy", () => {
    expect(PutPolicyRequest.safeParse({ if_version: 3, document }).error).toBeUndefined();
    expect(ok({ if_version: 1, document })).toBe(true);
    expect(ok({ if_version: null, document })).toBe(true);
  });

  it("refuses an if_version that is missing, not an integer of at least 1, or not null", () => {
    expect(ok({ document })).toBe(false);
    for (const [i, bad] of [0, -1, 1.5, "3", true, [], {}, undefined].entries())
      expect(ok({ if_version: bad, document }), `case ${String(i)}`).toBe(false);
  });

  it("refuses a missing or invalid document, a principal and any extra key", () => {
    expect(ok({ if_version: 3 })).toBe(false);
    expect(ok({ if_version: 3, document: { ...document, default: "ALLOW" } })).toBe(false);
    for (const field of ["org_id", "client_id", "agent_id", "user_id", "template_id", "extra"])
      expect(ok({ if_version: 3, document, [field]: ID }), field).toBe(false);
  });

  it("leaves the frozen request of POST /v1/policy/versions without a precondition", () => {
    expect(PublishPolicyRequest.safeParse({ document }).success).toBe(true);
    expect(PublishPolicyRequest.safeParse({ if_version: 3, document }).success).toBe(false);
  });
});

describe("policy_version_conflict", () => {
  it("is a 409 that is not retryable, and differs from version_conflict and policy_changed", () => {
    expect(PROBLEMS.policy_version_conflict).toMatchObject({ status: 409, retryable: false });
    expect(PROBLEMS.policy_version_conflict.title).not.toBe(PROBLEMS.version_conflict.title);
    expect(PROBLEMS.policy_version_conflict.title).not.toMatch(/wallet/i);
    expect(PROBLEMS.policy_changed.retryable).toBe(true);
  });
});

describe("PUT /v1/policy in the OpenAPI document", () => {
  it("is an implemented operation of a person: a human key with policies:write or a session", () => {
    const put = op("/v1/policy", "put");
    expect(put?.["operationId"]).toBe("putPolicy");
    expect(put?.["x-levyrail-status"]).toBe("implemented");
    expect(put?.["security"]).toEqual([{ apiKey: ["policies:write"] }, { sessionCookie: [] }]);
    expect(JSON.stringify(put?.["requestBody"])).toContain(
      '"#/components/schemas/PutPolicyRequest"',
    );
    expect(JSON.stringify(put?.responses["201"])).toContain(
      '"#/components/schemas/PublishPolicyResponse"',
    );
    // a session writes with the CSRF token (spec §6.1)
    expect(JSON.stringify(put?.["parameters"])).toContain('"X-CSRF-Token"');
  });

  it("names its refusals: the 403 codes, the 400, the 422 and the 409", () => {
    const put = op("/v1/policy", "put");
    for (const code of [
      "wrong_principal_kind",
      "forbidden_scope",
      "csrf_failed",
      "insufficient_role",
      "account_locked",
    ])
      expect(put?.responses["403"]?.description, code).toContain(code);
    expect(put?.responses["400"]?.description).toContain("validation_failed");
    expect(put?.responses["422"]?.description).toContain("invalid_policy");
    expect(put?.responses["409"]?.description).toContain("policy_version_conflict");
  });

  it("keeps GET /v1/policy and POST /v1/policy/versions as they were, the POST without a 409", () => {
    expect(Object.keys(loadDoc().paths["/v1/policy"] ?? {}).sort()).toEqual(["get", "put"]);
    expect(op("/v1/policy", "get")?.["x-levyrail-status"]).toBe("implemented");
    const post = op("/v1/policy/versions", "post");
    expect(post?.["x-levyrail-status"]).toBe("implemented");
    expect(post?.responses["409"]).toBeUndefined();
    expect(JSON.stringify(post?.["requestBody"])).toContain(
      '"#/components/schemas/PublishPolicyRequest"',
    );
  });
});

describe("the spec (§4.5b, the index and the problem codes)", () => {
  const spec = loadSpec();

  it("lists PUT /v1/policy as implemented, human, policies:write", () => {
    const rows = specTable(spec, "## 2. Endpoint index").map((r) => r.slice(0, 4).join(" | "));
    expect(rows).toContain("`PUT /v1/policy` | human | `policies:write` | `implemented`");
  });

  it("lists the code with its status and retryability", () => {
    const rows = specTable(spec, "### 4.10 Problem codes of delegated mode");
    const row = rows.find((r) => r[0] === "`policy_version_conflict`");
    expect(row?.slice(0, 3)).toEqual(["`policy_version_conflict`", "409", "no"]);
  });

  it("states the request, the refusals and what the catalog's templates do not say", () => {
    const section = spec.slice(spec.indexOf("### 4.5b "), spec.indexOf("### 4.6 "));
    const text = section.replace(/\s+/g, " ");
    for (const s of [
      '`{ "if_version": integer ≥ 1 | null, "document": PolicyDocument }`',
      "minimum role `admin`",
      "`409 policy_version_conflict` (not retryable), nothing written and no version number used",
      "A serialization failure of the database is the generic error, never this `409`.",
      "`POST /v1/policy/versions` is unchanged",
      "**every other action is denied**",
      "**any HTTP method**",
      "**any port and both `http` and `https`**",
      "it is not a spending limit",
      "**not proof**",
    ])
      expect(text, s).toContain(s);
    for (const id of ["`ask-first.v1`", "`wordpress-ask-first.v1`", "`own-api-calls.v1`"])
      expect(text, id).toContain(id);
  });
});
