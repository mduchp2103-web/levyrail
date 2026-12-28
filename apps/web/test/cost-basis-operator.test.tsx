// A metered value an operator settled at the cap (basis operator_decision, ADR-004b §3) is named in
// words, like every other basis, not as the raw value (the F8-13 review's nit). Two currencies.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CostTable } from "../src/CostTable.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import type { CostValues } from "../src/planned.js";

afterEach(cleanup);

type Line = ActionReceipt["cost"]["lines"][number] & CostValues;

describe.each(["USD", "EUR"])("an operator's settlement in %s", (currency) => {
  it("is labelled in words in the metered column", () => {
    const line: Line = {
      kind: "action",
      operation_id: "op-9",
      cost_status: "METERED",
      amount: { state: "known", amount_micros: "500000", basis: "operator_decision" },
      estimated: { state: "known", amount_micros: "500000", basis: "server_cap" },
      reserved: { state: "not_applicable", note: "released" },
      metered: { state: "known", amount_micros: "500000", basis: "operator_decision" },
      reconciled: { state: "not_applicable", note: "no billing source" },
    };
    render(
      <CostTable
        cost={{ currency, lines: [line], total: { state: "known", amount_micros: "500000" } }}
      />,
    );
    const shown = screen.getAllByRole("cell").map((c) => c.textContent);
    expect(shown).toContain(`0.50 ${currency} (settled by the operator)`);
    expect(shown.join(" ")).not.toContain("operator_decision");
  });
});
