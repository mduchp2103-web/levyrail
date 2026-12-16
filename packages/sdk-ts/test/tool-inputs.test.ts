// The six tools' inputs as data (ADR-024 §2.2): the one module the MCP server (zod 4) and the
// AgentKit provider (zod 3) build their schemas from.
import { describe, expect, it } from "vitest";
import { TOOL_INPUTS, type ToolInputField, type ToolInputObject } from "../src/index.js";

const names = (o: ToolInputObject, path = ""): string[] =>
  Object.entries(o.fields).flatMap(([k, f]: [string, ToolInputField]) => [
    `${path}${k}`,
    ...(f.type === "object" ? names(f, `${path}${k}.`) : []),
    ...(f.type === "array" ? names(f.items, `${path}${k}[].`) : []),
  ]);

describe("TOOL_INPUTS", () => {
  it("names the six tools", () => {
    expect(Object.keys(TOOL_INPUTS)).toEqual([
      "propose_action",
      "check_budget",
      "get_receipt",
      "get_action",
      "list_actions",
      "report_result",
    ]);
  });

  it("has no field that names a tenant, a key or a token, at any depth (rule 2)", () => {
    // the one allowed: the request's own idempotency key, which scopes nothing
    const allowed = new Set(["idempotency_key"]);
    for (const [tool, o] of Object.entries(TOOL_INPUTS))
      for (const n of names(o).filter((x) => !allowed.has(x)))
        expect(n, `${tool}.${n}`).not.toMatch(/org|client|agent|tenant|key|token|secret|auth/i);
  });

  it("states every amount as a decimal string of micro-units, never a number (rule 1)", () => {
    const amounts = Object.values(TOOL_INPUTS)
      .flatMap((o) => names(o))
      .filter((n) => n.endsWith("amount_micros"));
    expect(amounts).toEqual(["estimate.amount_micros", "cost.items[].amount_micros"]);
    const { estimate } = TOOL_INPUTS.propose_action.fields;
    expect(estimate.fields.amount_micros.type).toBe("string");
    expect(TOOL_INPUTS.report_result.fields.cost.fields.items.items.fields.amount_micros.type).toBe(
      "string",
    );
  });

  it("checks the cost: items only with reported, and each amount within the API's bound", () => {
    const check = TOOL_INPUTS.report_result.fields.cost.check;
    const item = (amount_micros: string) => ({
      provider_id: "p",
      provider_request_id: "r",
      amount_micros,
    });
    expect(check({ state: "unknown" })).toEqual([]);
    expect(check({ state: "reported", items: [item("9223372036854775807")] })).toEqual([]);
    expect(check({ state: "reported" })).toEqual([
      "items go with state reported, and only with it",
    ]);
    expect(check({ state: "unknown", items: [] })).toEqual([
      "items go with state reported, and only with it",
    ]);
    expect(check({ state: "reported", items: [item("9223372036854775808")] })).toEqual([
      "amount_micros is at most 9223372036854775807",
    ]);
  });
});
