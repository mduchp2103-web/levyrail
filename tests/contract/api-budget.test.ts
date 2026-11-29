// LEV-014: public schemas of the budget check and the operator resolution of an UNKNOWN
// (docs/api-spec-v1.md §4.4, §4.7). Every negative case changes one
// field of a valid example, so it can only fail for the reason its name gives.
import {
  BudgetStatus,
  ResolveUnknownRequest,
  ResolveUnknownResponse,
} from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";

const ID = "01900000-0000-7000-8000-000000000000";
const T = "2026-12-10T10:00:00Z";

interface Parser {
  safeParse(value: unknown): { success: boolean };
}
const ok = (schema: Parser, value: unknown) => schema.safeParse(value).success;

const budget = {
  budget_id: ID,
  currency: "USD",
  period: { start: "2026-12-01T00:00:00Z", end: "2027-01-01T00:00:00Z" },
  limit_micros: "10000000",
  spent_micros: "8341",
  held_micros: "250000",
  available_micros: "9741659",
  blocked: false,
  blocked_reason: null,
};
const resolve = { resolution: "confirmed_not_written", note: "checked the target system" };

describe("request schemas", () => {
  it("ResolveUnknownRequest accepts its documented example", () => {
    expect(ok(ResolveUnknownRequest, resolve)).toBe(true);
  });

  it("ResolveUnknownRequest refuses a principal or any unknown field", () => {
    for (const field of ["org_id", "client_id", "agent_id", "user_id", "extra"])
      expect(ok(ResolveUnknownRequest, { ...resolve, [field]: ID }), field).toBe(false);
  });
});

describe("budget check", () => {
  const parse = (over: object) => ok(BudgetStatus, { ...budget, ...over });

  it("accepts the example and a negative available after an overage", () => {
    expect(parse({})).toBe(true);
    expect(parse({ available_micros: "-120000" })).toBe(true);
    expect(parse({ blocked: true, blocked_reason: "overage", available_micros: "-120000" })).toBe(
      true,
    );
  });

  it("lets only available be negative, and holds every amount as a canonical string", () => {
    for (const field of ["limit_micros", "spent_micros", "held_micros"])
      for (const bad of ["-1", "-0", "00", "0123", 8341, "0.25", "9".repeat(31)])
        expect(parse({ [field]: bad }), `${field} ${String(bad)}`).toBe(false);
    for (const bad of ["-0", "00", "-05", 1, "9".repeat(31)])
      expect(parse({ available_micros: bad }), String(bad)).toBe(false);
  });

  it("is blocked exactly when it has a reason (budgets_block_reason)", () => {
    expect(parse({ blocked: true, blocked_reason: null })).toBe(false);
    expect(parse({ blocked: false, blocked_reason: "overage" })).toBe(false);
  });

  it("has a period that ends after it starts, and names no tenant", () => {
    const period = (start: string, end: string) => parse({ period: { start, end } });
    expect(period(T, "2026-12-10T10:00:01Z")).toBe(true);
    expect(period(T, T)).toBe(false);
    expect(period("2027-01-01T00:00:00Z", T)).toBe(false);
    expect(parse({ org_id: ID })).toBe(false);
    expect(parse({ period: { ...budget.period, org_id: ID } })).toBe(false);
  });
});

describe("operator resolution of an UNKNOWN", () => {
  const parse = (over: object) => ok(ResolveUnknownRequest, { ...resolve, ...over });

  it("takes one of two resolutions", () => {
    expect(parse({ resolution: "confirmed_executed" })).toBe(true);
    for (const bad of ["confirmed_failed", "", null])
      expect(parse({ resolution: bad })).toBe(false);
  });

  it("needs a note a person can read: bounded after NFC, no NUL, not blank", () => {
    expect(parse({ note: "x".repeat(1000) })).toBe(true);
    expect(parse({ note: "x".repeat(1001) })).toBe(false);
    expect(parse({ note: "é".repeat(600) })).toBe(true); // 600 characters after NFC
    expect(parse({ note: "é".repeat(1001) })).toBe(false);
    expect(parse({ note: "line one\n\tline two" })).toBe(true);
    for (const bad of ["", "   ", "\n\t", "​", "　", "a\u0000b", "a\u0007b"])
      expect(parse({ note: bad }), JSON.stringify(bad)).toBe(false);
  });

  it("answers with the execution status and the evidence level", () => {
    const res = { action_id: ID, execution_status: "SUCCEEDED", evidence_level: "self_reported" };
    expect(ok(ResolveUnknownResponse, res)).toBe(true);
    expect(ok(ResolveUnknownResponse, { ...res, evidence_level: null })).toBe(true);
    expect(ok(ResolveUnknownResponse, { ...res, execution_status: "DONE" })).toBe(false);
    expect(ok(ResolveUnknownResponse, { ...res, extra: 1 })).toBe(false);
  });
});
