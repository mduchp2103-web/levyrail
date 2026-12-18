// The report's download and the client version's branding on the design system (spec v1, Reports):
// each is a Card with its heading, the download is a ui button and the branding's Save the one
// primary. Two tenants (rule 16): each org's page shows its own branding only.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { BrandingApi } from "../src/branding.js";
import { Report } from "../src/Report.js";
import type { MonthlyReport } from "../src/report.js";

afterEach(cleanup);

const report = (month: string): MonthlyReport => ({
  month,
  generated_at: `${month}-28T12:00:00Z`,
  totals: {
    proposed: 0,
    approved_by_person: 0,
    refused_by_person: 0,
    refused_by_policy: 0,
    succeeded: 0,
    failed: 0,
    unknown: 0,
    in_progress: 0,
    succeeded_by_evidence: { verified: 0, observed: 0, self_reported: 0 },
  },
  cost: [],
  x402_payments: [],
  budget: null,
  rows: [],
  more: false,
});
const branding = (name: string): BrandingApi => ({
  getReportBranding: () =>
    Promise.resolve({
      display_name: name,
      logo_url: null,
      accent_color: null,
      footer_text: null,
      updated_at: "2026-12-01T00:00:00Z",
    }),
  setReportBranding: () => Promise.reject(new Error("not used")),
});
const DEC_8 = () => new Date("2026-12-08T23:30:00Z");

async function shown(name: string) {
  render(
    <Report
      api={{ getReport: (m) => Promise.resolve(report(m ?? "2026-12")) }}
      now={DEC_8}
      branding={branding(name)}
      exporter={{
        api: { exportMonth: () => Promise.reject(new Error("not used")) },
        role: "admin",
      }}
    />,
  );
  await screen.findByRole("button", { name: "Save the branding" });
}

describe("the report's download and branding on the design system", () => {
  for (const [org, name, other] of [
    ["a", "Agency A", "Agency B"],
    ["b", "Agency B", "Agency A"],
  ] as const)
    it(`org ${org}: the download and the branding are cards, with one primary`, async () => {
      await shown(name);
      const download = screen.getByRole("region", { name: "Download" });
      expect(download.classList.contains("lr-card")).toBe(true);
      const csv = within(download).getByRole("button", { name: "Download CSV for this month" });
      expect(csv.classList.contains("lr-btn--secondary")).toBe(true);
      const brand = screen.getByRole("region", { name: "Your brand on the client version" });
      expect(brand.classList.contains("lr-card")).toBe(true);
      const save = within(brand).getByRole("button", { name: "Save the branding" });
      expect(save.classList.contains("lr-btn--primary")).toBe(true);
      expect(document.querySelectorAll(".lr-btn--primary")).toHaveLength(1);
      expect(save.closest("form")?.classList.contains("branding-form")).toBe(true);
      expect(within(brand).getByTestId("stored-branding").textContent).toContain(name);
      expect(document.body.textContent).not.toContain(other);
    });
});
