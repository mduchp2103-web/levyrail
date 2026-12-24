import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { BrandingApi } from "../src/branding.js";
import { ClientReport } from "../src/ClientReport.js";
import type { MonthlyReport, ReportApi } from "../src/report.js";

/**
 * C5 walk 8, W8-6: the client's cost tile names the column of the cost table it equals
 * ("Measured"), so a client does not add the table's columns and find another total. Words: C9
 * 8030679465. The value is unchanged (hard rule 7). Two agencies, two currencies.
 */
afterEach(cleanup);

const report = (currency: string): MonthlyReport => ({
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
      currency,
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
const api = (name: string, currency: string): ReportApi & BrandingApi => ({
  getReport: () => Promise.resolve(report(currency)),
  getReportBranding: () =>
    Promise.resolve({
      display_name: name,
      logo_url: null,
      accent_color: null,
      footer_text: null,
      updated_at: "2026-12-01T09:00:00Z",
    }),
  setReportBranding: () => Promise.reject(new Error("not used")),
});

describe("the client's cost tile names its column", () => {
  it.each([
    ["Agency A", "EUR"],
    ["Agency B", "PLN"],
  ])("%s", async (name, currency) => {
    render(<ClientReport api={api(name, currency)} now={() => new Date("2026-12-08T10:00:00Z")} />);
    const summary = await screen.findByTestId("client-summary");
    const tile = within(summary).getByText("Measured").closest(".client-tile");
    expect(tile?.textContent).toContain(`1.00 ${currency} + 1 pending`);
    expect(tile?.textContent).toContain(
      "as in the cost table below; checked and self-reported costs are listed there separately",
    );
    expect(within(summary).queryByText("Cost")).toBeNull();
    expect(screen.getByRole("columnheader", { name: "Measured" })).toBeTruthy();
  });
});
