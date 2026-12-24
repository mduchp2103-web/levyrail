// Walk 6, W6-5: a line whose best-known amount is pending with a hold, but which sends no
// `reserved` of its own, shows that hold in the Reserved column; it never reads "not reported" there
// while the same row says "reserved 0.25 USD". Hard rule 7: no column becomes 0, and a line with
// its own `reserved` or with no hold keeps what it had.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CostTable } from "../src/CostTable.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import type { CostValues } from "../src/planned.js";

afterEach(cleanup);

type Line = ActionReceipt["cost"]["lines"][number] & CostValues;
const ZERO = /^-?0+([.,]0+)?( [A-Z]{3})?$/;

function reservedCell(line: Line, currency = "USD"): string | null {
  render(
    <CostTable
      cost={{ currency, lines: [line], total: { state: "pending", known_micros: "0" } }}
    />,
  );
  return screen.getAllByRole("cell")[3]?.textContent ?? null;
}

const pendingLine = (reserved_micros?: string): Line => ({
  kind: "generation",
  operation_id: "op-1",
  cost_status: "PENDING",
  amount:
    reserved_micros === undefined ? { state: "pending" } : { state: "pending", reserved_micros },
});

describe("the Reserved column while the cost is pending", () => {
  it.each([
    ["250000", "USD", "0.25 USD"],
    ["1", "EUR", "0.000001 EUR"],
  ])("shows the hold %s when the line sends no reserved of its own", (micros, currency, shown) => {
    const text = reservedCell(pendingLine(micros), currency);
    expect(text).toBe(shown);
    expect(text).not.toMatch(ZERO);
  });

  it("stays 'not reported' when there is no hold either", () => {
    expect(reservedCell(pendingLine())).toBe("not reported");
  });

  it("keeps the line's own reserved value when it has one", () => {
    const line = { ...pendingLine("250000"), reserved: { state: "pending" } } as Line;
    expect(reservedCell(line)).toBe("pending");
  });
});
