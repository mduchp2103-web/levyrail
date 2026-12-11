import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CostTable } from "../src/CostTable.js";
import type { ActionReceipt } from "../src/levyrail-api.js";
import { formatMicros } from "../src/money.js";
import type { CostValues, Exact } from "../src/planned.js";

afterEach(cleanup);

type Cost = ActionReceipt["cost"];
type Line = Cost["lines"][number] & CostValues;
type Total = Cost["total"] & { exact?: Exact };

function cells(line: Line, total: Total): (string | null)[] {
  render(<CostTable cost={{ currency: "USD", lines: [line], total }} />);
  return screen.getAllByRole("cell").map((c) => c.textContent);
}
const totalText = () => screen.getByTestId("cost-total").textContent;
/** No cell and no total may read as a zero amount. */
const ZERO = /^(Total: )?-?0+([.,]0+)?( [A-Z]{3})?$/;

describe("money on the screen (hard rule 1)", () => {
  it("formats micro-unit strings exactly, without number arithmetic or rounding", () => {
    expect(formatMicros("1500000")).toBe("1.50");
    expect(formatMicros("1")).toBe("0.000001");
    expect(formatMicros("0")).toBe("0.00");
    expect(formatMicros("-500000")).toBe("-0.50");
    expect(formatMicros("-2500001")).toBe("-2.500001");
    expect(formatMicros("123456789012345678901234567890")).toBe("123456789012345678901234.56789");
    expect(formatMicros("9007199254740993")).toBe("9007199254.740993"); // above 2^53
    for (const bad of ["", "1.5", "1e3", " 1", "abc", "0x10", "1".repeat(41)])
      expect(formatMicros(bad)).toBeNull();
  });
});

describe("cost axis of a receipt (spec LEV-005 §3.4, hard rule 7)", () => {
  it("a pending cost is the word pending, in every column and in the total, never 0", () => {
    const shown = cells(
      {
        kind: "generation",
        operation_id: "op-1",
        cost_status: "PENDING",
        amount: { state: "pending", reserved_micros: "250000" },
        estimated: { state: "known", amount_micros: "250000", basis: "server_cap" },
        // No basis: the older answer this case stands for; only the type is widened.
        reserved: { state: "known", amount_micros: "250000" } as NonNullable<Line["reserved"]>,
        metered: { state: "pending" },
        reconciled: { state: "pending" },
      },
      { state: "pending", known_micros: "0" },
    );
    expect(shown).toEqual([
      "generation",
      "PENDING",
      "0.25 USD (server cap)",
      "0.25 USD",
      "pending",
      "pending",
      "pending (reserved 0.25 USD)",
    ]);
    expect(totalText()).toBe("Total: pending");
    for (const text of [...shown, totalText()]) expect(text).not.toMatch(ZERO);
  });

  it("the four values are four columns; a customer figure is labelled self-reported", () => {
    const shown = cells(
      {
        kind: "generation",
        operation_id: "op-2",
        cost_status: "METERED",
        amount: { state: "known", amount_micros: "310000", basis: "provider_usage" },
        estimated: { state: "known", amount_micros: "400000", basis: "customer_estimate" },
        reserved: { state: "not_applicable", note: "released" },
        metered: { state: "known", amount_micros: "310000", basis: "customer_reported" },
        reconciled: { state: "not_applicable", note: "no billing source" },
      },
      { state: "known", amount_micros: "310000" },
    );
    expect(shown.slice(2, 6)).toEqual([
      "0.40 USD (customer estimate)",
      "n/a (released)",
      "0.31 USD (self-reported by the customer)",
      "n/a (no billing source)",
    ]);
    expect(totalText()).toBe("Total: 0.31 USD");
  });

  it("today's server (no four values): its amount is shown as best known, the rest 'not reported'", () => {
    const shown = cells(
      {
        kind: "generation",
        operation_id: "op-4",
        cost_status: "RECONCILED",
        amount: {
          state: "known",
          amount_micros: "310000",
          basis: "provider_billing",
          level: "invoice",
        },
      },
      { state: "known", amount_micros: "310000" },
    );
    expect(shown.slice(2)).toEqual([
      "not reported",
      "not reported",
      "not reported",
      "not reported",
      "0.31 USD (provider billing, invoice)",
    ]);
    cleanup();
    const publish = cells(
      {
        kind: "publish",
        operation_id: null,
        cost_status: "NOT_APPLICABLE",
        amount: { state: "not_applicable", note: "no_per_publish_fee" },
      },
      { state: "known", amount_micros: "0" },
    );
    expect(publish[6]).toBe("n/a (no_per_publish_fee)");
  });

  it("a fractional amount shows the server's rounded-up value with the exact value on hover, also in the total", () => {
    const exact = { num: "12345671", den: "10" };
    cells(
      {
        kind: "generation",
        operation_id: "op-3",
        cost_status: "METERED",
        amount: { state: "known", amount_micros: "1234568", basis: "provider_usage" },
        metered: { state: "known", amount_micros: "1234568", basis: "provider_usage", exact },
      },
      { state: "known", amount_micros: "1234568", exact },
    );
    const hovers = screen.getAllByTitle("exact: 12345671/10 micro-units, rounded up");
    expect(hovers.map((h) => h.textContent)).toEqual(["1.234568 USD", "1.234568 USD"]);
    expect(totalText()).toBe("Total: 1.234568 USD");
  });

  it("a partly known total is pending with what is known so far; an unreadable amount says so", () => {
    cells(
      {
        kind: "generation",
        operation_id: null,
        cost_status: "PENDING",
        amount: { state: "pending" },
        metered: { state: "known", amount_micros: "12.5" } as NonNullable<Line["metered"]>,
      },
      { state: "pending", known_micros: "120000" },
    );
    expect(totalText()).toBe("Total: pending (known so far: 0.12 USD)");
    expect(screen.getAllByRole("cell")[4]?.textContent).toBe("unreadable amount");
  });

  it("two lines of the same operation are two rows", () => {
    const line: Line = {
      kind: "generation",
      operation_id: "same",
      cost_status: "PENDING",
      amount: { state: "pending" },
    };
    render(
      <CostTable
        cost={{
          currency: "USD",
          lines: [line, line],
          total: { state: "pending", known_micros: "0" },
        }}
      />,
    );
    expect(screen.getAllByRole("row")).toHaveLength(3);
  });
});
