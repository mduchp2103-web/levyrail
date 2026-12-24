import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Report } from "../src/Report.js";
import type { MonthlyReport } from "../src/report.js";

/**
 * C5 walk 5 #5: the cost headline takes the name of the cost table's column it equals, and points
 * at the column of pending actions; its value is unchanged (hard rule 7). Words: C9 8024354458.
 */
afterEach(cleanup);

const report = (org: "a" | "b"): MonthlyReport => ({
  month: "2026-12",
  generated_at: "2026-12-28T12:00:00Z",
  totals: {
    proposed: 1,
    approved_by_person: 0,
    refused_by_person: 0,
    refused_by_policy: 0,
    succeeded: 0,
    failed: 0,
    unknown: 0,
    in_progress: 1,
    succeeded_by_evidence: { verified: 0, observed: 0, self_reported: 0 },
  },
  cost: [
    {
      currency: org === "a" ? "EUR" : "PLN",
      metered_micros: "1250000",
      self_reported_micros: "250000",
      measured_micros: "1000000",
      reconciled_micros: "420000",
      pending_actions: 1,
    },
  ],
  x402_payments: [],
  budget: null,
  rows: [],
  more: false,
});

describe("the cost headline names its column", () => {
  it.each(["a", "b"] as const)("workspace %s", async (org) => {
    render(
      <Report
        api={{ getReport: () => Promise.resolve(report(org)) }}
        now={() => new Date("2026-12-08T10:00:00Z")}
      />,
    );
    const card = await screen.findByRole("group", { name: "Metered, not self-reported" });
    const cur = org === "a" ? "EUR" : "PLN";
    expect(within(card).getByText(`1.00 ${cur} + 1 pending`)).toBeTruthy();
    expect(card.textContent).toContain(
      "as in the cost table below; pending actions in its last column",
    );
    // The same figure, under the same name, in the table.
    expect(
      screen.getByRole("columnheader", { name: "of the metered: not self-reported" }),
    ).toBeTruthy();
    expect(screen.queryByText("Measured cost")).toBeNull();
  });
});
