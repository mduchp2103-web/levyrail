// ADR-034 §3.2 (docs/api-spec-v1.md §6.6j): the version the person saw, in the request and in the problem.
import { CreateConfirmationRequest } from "../../packages/contracts/src/api/index.js";
import { Problem, problem } from "../../packages/contracts/src/problem.js";
import { describe, expect, it } from "vitest";
import { loadDoc } from "./doc.js";

const ID = "01900000-0000-7000-8000-000000000000";
const takes = (body: unknown) => CreateConfirmationRequest.safeParse(body).success;

describe("receipt_version of a confirmation request", () => {
  it("is optional, and an integer of the stored range", () => {
    for (const v of [undefined, 1, 2_147_483_647])
      expect(takes({ as: "agency", receipt_version: v }), String(v)).toBe(true);
    for (const v of [0, -1, 1.5, 2_147_483_648, null, "1"])
      expect(takes({ as: "agency", receipt_version: v }), String(v)).toBe(false);
  });

  it("belongs to a confirmation, never to a withdrawal", () => {
    expect(takes({ withdraws: ID })).toBe(true);
    expect(takes({ withdraws: ID, receipt_version: 1 })).toBe(false);
  });
});

describe("receipt_version_changed", () => {
  const body = problem("receipt_version_changed", { current_receipt_version: 3 });

  it("is a 409 that no retry changes, and always names the current version", () => {
    expect(Problem.parse(body)).toEqual(body);
    expect(body).toMatchObject({ status: 409, retryable: false, current_receipt_version: 3 });
    expect(Problem.safeParse(problem("receipt_version_changed")).success).toBe(false);
  });

  it("is the only code that names one", () => {
    const other = problem("already_confirmed", { current_receipt_version: 3 });
    expect(Problem.safeParse(other).success).toBe(false);
  });

  it("the OpenAPI problem has the member, for typed clients", () => {
    const { schemas } = loadDoc().components as {
      schemas: { Problem: { properties: Record<string, unknown> } };
    };
    expect(schemas.Problem.properties["current_receipt_version"]).toMatchObject({
      type: "integer",
      minimum: 1,
    });
  });

  it.each(["/v1/actions/{id}/confirmations", "/v1/verifications/{id}/confirmations"])(
    "%s says so in its 409",
    (path) => {
      const op = loadDoc().paths[path]?.["post"] as { responses: Record<string, unknown> };
      expect(JSON.stringify(op.responses["409"])).toContain("receipt_version_changed");
    },
  );
});
