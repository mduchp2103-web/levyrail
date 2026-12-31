// ADR-004d §2.2 (docs/api-spec-v1.md §4.4a): the public shapes of the owner's list and two decisions.
// Every negative case changes one field of a valid example.
import {
  BudgetBlock,
  ClearBudgetBlockRequest,
  ClearedBudgetBlock,
  HeldCost,
  ListOpenBudgetQuery,
  OpenBudget,
  SettleHeldCostRequest,
  SettledHeldCost,
} from "../../packages/contracts/src/api/index.js";
import { PROBLEMS, Problem, problem } from "../../packages/contracts/src/problem.js";
import { describe, expect, it } from "vitest";
import { loadDoc } from "./doc.js";

const doc = loadDoc() as unknown as {
  paths: Record<string, Record<string, Record<string, unknown>>>;
};
const ID = "01900000-0000-7000-8000-000000000000";
const AT = "2026-12-31T12:00:00.000Z";
interface Parser {
  safeParse(value: unknown): { success: boolean };
}
const ok = (schema: Parser, value: unknown) => schema.safeParse(value).success;

const USD = (amount_micros: unknown) => ({ amount_micros, currency: "USD" });
const block = {
  block_id: ID,
  currency: "USD",
  sandbox: false,
  since: AT,
  reason: "overage",
  operation_id: ID,
  action_id: ID,
};
const held = {
  operation_id: ID,
  action_id: ID,
  action_type: "http.request",
  currency: "USD",
  sandbox: true,
  held_micros: "250000",
  metered: null,
  since: AT,
  reason: "no_cost_reported",
};
const settled = {
  operation_id: ID,
  decision: "charged_at_cap",
  cost_status: "METERED",
  metered: USD("250000"),
  note: "the invoice shows it",
  settled_at: AT,
};
const cleared = { block_id: ID, note: "read it", cleared_at: AT, budget_open: false };

describe("what waits for the owner", () => {
  it("a block may have no known cause, and never an action without its operation", () => {
    expect(ok(BudgetBlock, block)).toBe(true);
    expect(ok(BudgetBlock, { ...block, operation_id: null, action_id: null })).toBe(true);
    expect(ok(BudgetBlock, { ...block, action_id: null })).toBe(true);
    expect(ok(BudgetBlock, { ...block, operation_id: null })).toBe(false);
    expect(ok(BudgetBlock, { ...block, reason: "" })).toBe(false);
  });

  it("a held cost says unknown as null, never as a missing or signed amount", () => {
    expect(ok(HeldCost, held)).toBe(true);
    expect(ok(HeldCost, { ...held, metered: USD("0"), reason: "usage_held_elsewhere" })).toBe(true);
    expect(ok(HeldCost, { ...held, action_id: null, action_type: null })).toBe(true);
    expect(ok(HeldCost, { ...held, action_id: null })).toBe(false);
    for (const bad of ["", "-1", 0, "1.5"])
      expect(ok(HeldCost, { ...held, metered: USD(bad) }), String(bad)).toBe(false);
    expect(ok(HeldCost, { ...held, metered: undefined })).toBe(false);
    expect(ok(HeldCost, { ...held, held_micros: null })).toBe(false);
    expect(ok(HeldCost, { ...held, reason: "other" })).toBe(false);
  });

  it("the list is closed, and its page size is 1 to 100", () => {
    const list = { blocks: [block], held: { data: [held], next_cursor: null } };
    expect(ok(OpenBudget, list)).toBe(true);
    expect(ok(OpenBudget, { ...list, org_id: ID })).toBe(false);
    for (const limit of ["1", "100"]) expect(ok(ListOpenBudgetQuery, { limit })).toBe(true);
    for (const limit of ["0", "101", "01", "x"])
      expect(ok(ListOpenBudgetQuery, { limit }), limit).toBe(false);
    expect(ok(ListOpenBudgetQuery, { currency: "USD" })).toBe(false);
  });
});

describe("the two decisions", () => {
  it("a decision needs one of the two words and a note a person can read; no principal in the body", () => {
    const body = { decision: "not_charged", note: "the provider shows no charge" };
    expect(ok(SettleHeldCostRequest, body)).toBe(true);
    expect(ok(SettleHeldCostRequest, { ...body, decision: "released" })).toBe(false);
    for (const note of [undefined, "", "  ", "a".repeat(1001)]) {
      expect(ok(SettleHeldCostRequest, { ...body, note })).toBe(false);
      expect(ok(ClearBudgetBlockRequest, { note })).toBe(false);
    }
    expect(ok(SettleHeldCostRequest, { ...body, user_id: ID })).toBe(false);
    expect(ok(ClearBudgetBlockRequest, { note: "read it" })).toBe(true);
    expect(ok(ClearBudgetBlockRequest, { note: "read it", budget_id: ID })).toBe(false);
  });

  it("RELEASED has no amount, METERED has one, and a cost at the cap is never RELEASED", () => {
    const released = { ...settled, cost_status: "RELEASED", metered: null };
    expect(ok(SettledHeldCost, settled)).toBe(true);
    expect(ok(SettledHeldCost, { ...released, decision: "not_charged" })).toBe(true);
    expect(ok(SettledHeldCost, { ...settled, decision: "not_charged" })).toBe(true);
    expect(ok(SettledHeldCost, released)).toBe(false);
    expect(ok(SettledHeldCost, { ...settled, metered: null })).toBe(false);
    expect(ok(SettledHeldCost, { ...released, metered: USD("0") })).toBe(false);
    expect(ok(ClearedBudgetBlock, cleared)).toBe(true);
    expect(ok(ClearedBudgetBlock, { ...cleared, budget_open: undefined })).toBe(false);
  });

  it.each(["cost_already_settled", "execution_open"] as const)(
    "%s is a 409 that a retry does not change",
    (code) => {
      expect(PROBLEMS[code]).toMatchObject({ status: 409, retryable: false });
      expect(Problem.parse(problem(code))).toEqual(problem(code));
    },
  );
});

describe("the operations", () => {
  it.each([
    ["/v1/budget/open", "get", "OpenBudget"],
    ["/v1/budget/held/{operation_id}/settle", "post", "SettledHeldCost"],
    ["/v1/budget/blocks/{block_id}/clear", "post", "ClearedBudgetBlock"],
  ] as const)("%s is a dashboard route of a session", (path, method, answer) => {
    const op = doc.paths[path]?.[method];
    expect(op?.["x-levyrail-audience"]).toBe("dashboard");
    expect(op?.["security"]).toEqual([{ sessionCookie: [] }]);
    expect(JSON.stringify(op?.["responses"])).toContain(`schemas/${answer}"`);
    expect(JSON.stringify(op)).toContain("required_role names it");
    // the read changes nothing; the two decisions ask for the token
    expect(JSON.stringify(op?.["parameters"] ?? []).includes("X-CSRF-Token")).toBe(
      method === "post",
    );
  });
});
