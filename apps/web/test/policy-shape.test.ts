import { describe, expect, it } from "vitest";
import { ApiProblem, type ApiClient } from "../src/api.js";
import { createPolicyApi } from "../src/policy.js";

const clientAnswering = (answer: unknown): ApiClient => ({
  request: <T>() => Promise.resolve(answer as T),
  resetScope: () => undefined,
});

const rule = (over: Record<string, unknown>) => ({
  version: 1,
  document_hash: "h",
  created_at: "t",
  document: {
    schema: "levyrail.policy.v1",
    default: "DENY",
    rules: [{ id: "r", effect: "DENY", ...over }],
  },
});

describe("the policy read checks the shape it renders", () => {
  it.each([
    ["an empty object", {}],
    ["a version without a document", { version: 1, document_hash: "h", created_at: "t" }],
    ["rules that are not a list", { version: 1, document: { default: "DENY", rules: "x" } }],
    ["null", null],
    ["a rule whose action_type is not a list", rule({ when: { action_type: "a.b" } })],
    ["a rule without an effect", rule({ effect: undefined })],
    ["a rule with an unknown effect", rule({ effect: "MAYBE" })],
    ["a rule whose id is not text", rule({ id: 5 })],
    ["a rule whose time window has no days list", rule({ when: { time_utc: { days: "mon" } } })],
    ["a rule whose hosts are not a list", rule({ when: { target: { hosts: "x" } } })],
    ["a rule that is not an object", { version: 1, document: { default: "DENY", rules: ["x"] } }],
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
