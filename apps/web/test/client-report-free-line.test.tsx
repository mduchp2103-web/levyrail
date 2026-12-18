// The client version on the free plan carries one footer line, "Generated with Levyrail"; a paid
// plan stays fully white-label, and so does a plan that could not be read (maintainer decision of
// 18/12, levyrail-ops #4 7843798518). Two workspaces, each with its own brand (rule 16).
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ReportBranding } from "../src/branding.js";
import { ClientReport } from "../src/ClientReport.js";
import type { Usage } from "../src/planned-account.js";
import type { MonthlyReport } from "../src/report.js";

afterEach(() => {
  cleanup();
  document.title = "";
});

const brand = (name: string): ReportBranding => ({
  display_name: name,
  logo_url: null,
  accent_color: null,
  footer_text: `${name}, prepared for our client`,
  updated_at: "2026-12-01T00:00:00Z",
});
const report = (proposed: number): MonthlyReport => ({
  month: "2026-12",
  generated_at: "2026-12-08T12:00:00Z",
  totals: {
    proposed,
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
const usage = (plan: string): Usage => ({
  plan,
  day: "2026-12-08",
  actions: { limit: 100, used: 1, remaining: 99, resets_at: "2026-12-09T00:00:00Z" },
});

const WORKSPACES = [
  { name: "Agency A", proposed: 7 },
  { name: "Agency B", proposed: 31337 },
] as const;

function show(name: string, proposed: number, getUsage?: () => Promise<Usage>) {
  render(
    <ClientReport
      api={{
        getReport: () => Promise.resolve(report(proposed)),
        getReportBranding: () => Promise.resolve(brand(name)),
        setReportBranding: () => Promise.reject(new Error("not on this page")),
        ...(getUsage === undefined ? {} : { getUsage }),
      }}
      now={() => new Date("2026-12-08T23:30:00Z")}
    />,
  );
  return screen.findByTestId("client-footer");
}
const settle = () => new Promise<void>((r) => setTimeout(r, 0));

describe("the client version's footer by plan", () => {
  for (const ws of WORKSPACES) {
    it(`${ws.name}, free plan: one "Generated with Levyrail" line, after the agency's own`, async () => {
      const footer = await show(ws.name, ws.proposed, () => Promise.resolve(usage("free")));
      const line = await screen.findByText("Generated with Levyrail");
      expect(footer.contains(line)).toBe(true);
      expect(footer.textContent).toContain(`${ws.name}, prepared for our client`);
      expect(footer.lastElementChild).toBe(line);
      expect(document.body.textContent.match(/Levyrail/g)).toHaveLength(1);
      expect(document.title).not.toMatch(/levyrail/i);
    });

    it(`${ws.name}, a paid plan: fully white-label`, async () => {
      await show(ws.name, ws.proposed, () => Promise.resolve(usage("plan_2")));
      await settle();
      expect(document.body.innerHTML).not.toMatch(/levyrail/i);
    });

    it(`${ws.name}, the plan could not be read: white-label, as a paid plan`, async () => {
      await show(ws.name, ws.proposed, () => Promise.reject(new TypeError("network")));
      await settle();
      expect(document.body.innerHTML).not.toMatch(/levyrail/i);
    });
  }

  it("without a plan reader: white-label", async () => {
    await show("Agency A", 7);
    await settle();
    expect(document.body.innerHTML).not.toMatch(/levyrail/i);
  });
});
