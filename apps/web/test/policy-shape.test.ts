import { describe, expect, it } from "vitest";
import { ApiProblem, type ApiClient } from "../src/api.js";
import { createPolicyApi } from "../src/policy.js";

const clientAnswering = (answer: unknown): ApiClient => ({
  request: <T>() => Promise.resolve(answer as T),
  resetScope: () => undefined,
});

describe("the policy read checks the shape it renders", () => {
  it.each([
    ["an empty object", {}],
    ["a version without a document", { version: 1, document_hash: "h", created_at: "t" }],
    ["rules that are not a list", { version: 1, document: { default: "DENY", rules: "x" } }],
    ["null", null],
    ["a string", "ok"],
  ])("%s is an invalid response, not a blank page", async (_, answer) => {
    const err = await createPolicyApi(clientAnswering(answer))
      .getPolicy()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiProblem);
    expect((err as ApiProblem).problem.code).toBe("invalid_response");
  });

  it("passes `version: null` and a well-formed version through unchanged", async () => {
    const none = { version: null };
    const some = {
      version: 2,
      document_hash: "h",
      created_at: "t",
      document: { schema: "levyrail.policy.v1", default: "DENY", rules: [] },
    };
    await expect(createPolicyApi(clientAnswering(none)).getPolicy()).resolves.toBe(none);
    await expect(createPolicyApi(clientAnswering(some)).getPolicy()).resolves.toBe(some);
  });
});
