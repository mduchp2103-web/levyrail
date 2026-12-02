import { describe, expect, it } from "vitest";
import { ApiProblem, type ApiClient } from "../src/api.js";
import { createPolicyApi } from "../src/policy.js";

function client(answer: () => Promise<unknown>) {
  const calls: [string, string, unknown][] = [];
  const c: ApiClient = {
    request: <T>(method: string, path: string, body?: unknown) => {
      calls.push([method, path, body]);
      return answer() as Promise<T>;
    },
    resetScope: () => undefined,
  };
  return { c, calls };
}
const OK = { version: 3, document_hash: "h", created_at: "t" };

describe("publishPolicy", () => {
  it("POSTs {document} to /v1/policy/versions once, with no tenant field and no key", async () => {
    const { c, calls } = client(() => Promise.resolve(OK));
    const doc = { schema: "levyrail.policy.v1", default: "DENY", rules: [] };
    await expect(createPolicyApi(c).publishPolicy(doc)).resolves.toEqual(OK);
    expect(calls).toEqual([["POST", "/v1/policy/versions", { document: doc }]]);
  });

  it.each([
    ["an empty object", {}],
    ["a version that is text", { ...OK, version: "3" }],
    ["no hash", { version: 3, created_at: "t" }],
    ["null", null],
  ])("%s is an invalid response, which is an unknown outcome", async (_, answer) => {
    const { c } = client(() => Promise.resolve(answer));
    const err = await createPolicyApi(c)
      .publishPolicy({})
      .catch((e: unknown) => e);
    expect((err as ApiProblem).problem.code).toBe("invalid_response");
  });

  it("never retries by itself: a rejection is one call", async () => {
    const { c, calls } = client(() => Promise.reject(new TypeError("x")));
    await createPolicyApi(c)
      .publishPolicy({})
      .catch(() => undefined);
    expect(calls).toHaveLength(1);
  });
});
