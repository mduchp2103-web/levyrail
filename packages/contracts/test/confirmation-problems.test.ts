import { describe, expect, it } from "vitest";
import { PROBLEMS, PROBLEM_CODES, Problem, problem } from "../src/index.js";

// ADR-034 §3.2, "The answers the routes give": the codes of the confirmation routes and their statuses.
const CONFIRMATION_CODES = [
  ["not_agency_member", 403],
  ["not_confirmable", 409],
  ["already_confirmed", 409],
  ["not_withdrawable", 409],
  ["confirmation_email_unchecked", 409],
  ["confirmation_request_open", 409],
  ["code_invalid", 409],
] as const;

describe("the problem codes of the confirmation routes (ADR-034 §3.2)", () => {
  it.each(CONFIRMATION_CODES)(
    "%s is a %i problem that parses and is not retryable",
    (code, status) => {
      expect(PROBLEM_CODES).toContain(code);
      const p = problem(code);
      expect(p.status).toBe(status);
      expect(p.type).toBe(`https://levyrail.com/problems/${code}`);
      expect(PROBLEMS[code].retryable).toBe(false);
      expect(Problem.parse(p)).toEqual(p);
    },
  );

  it("not_agency_member names no role: no role of the client org fixes it", () => {
    expect(problem("not_agency_member")).not.toHaveProperty("required_role");
    expect(
      Problem.safeParse({ ...problem("not_agency_member"), required_role: "admin" }).success,
    ).toBe(false);
  });

  it("insufficient_role still names the least role, and only it does", () => {
    expect(problem("insufficient_role", { required_role: "approver" })).toMatchObject({
      status: 403,
      required_role: "approver",
    });
    expect(Problem.safeParse({ ...problem("code_invalid"), required_role: "admin" }).success).toBe(
      false,
    );
  });
});
