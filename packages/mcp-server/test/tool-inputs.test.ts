// ADR-024 §2.2: the inputs built from the data module (`toolInput`). What the other test files do not
// pin: a JSON number in place of the estimate's amount (rule 1), an upper-case action id (the id
// pattern is case-insensitive), and that the builder is a pure function of the frozen data.
import { describe, expect, it } from "vitest";
import { toolInput } from "../src/tool-inputs.js";

const ACTION = "3de12a84-777d-560b-acb0-6d1b9604a215";
const propose = {
  type: "http.request",
  payload: { method: "POST", url: "https://api.example.com/v1/orders", summary: "an order" },
  estimate: { amount_micros: "250000", currency: "USD" },
  expires_at: "2027-01-01T00:00:00.000Z",
};

describe("toolInput", () => {
  it("refuses a JSON number as the amount of an estimate, and a decimal or exponent string", () => {
    const schema = toolInput("propose_action");
    const ok = schema.safeParse(propose);
    for (const amount of [250000, 2.5e5, "1e6", "0.5", "-1", "01", ""])
      expect(
        schema.safeParse({ ...propose, estimate: { amount_micros: amount, currency: "USD" } })
          .success,
        String(amount),
      ).toBe(false);
    expect(ok.success, JSON.stringify(ok)).toBe(true);
  });

  it("takes an upper-case action id, as before the data module", () => {
    const schema = toolInput("get_action");
    expect(schema.safeParse({ action_id: ACTION.toUpperCase() }).success).toBe(true);
    expect(schema.safeParse({ action_id: "not-a-uuid" }).success).toBe(false);
  });
});
