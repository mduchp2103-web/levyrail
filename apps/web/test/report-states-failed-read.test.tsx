import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { ReportBranding } from "../src/branding.js";
import { ClientReport } from "../src/ClientReport.js";
import type { MonthlyReport, ReportRow } from "../src/report.js";

/**
 * C7's nit N1 on #2560: "but the independent read did not match" is only for a success. A run
 * that failed and whose read failed too carries no such line. Two orgs, one row each.
 */
afterEach(cleanup);

const row = (n: number, more: Partial<ReportRow>): ReportRow => ({
  action_id: `00000000-0000-4000-8000-00000000000${String(n)}`,
  created_at: "2026-12-03T10:00:00Z",
  type: `type.n${String(n)}`,
  target: "site.example",
  agent_name: "agent",
  policy_decision: "ALLOW",
  approval: null,
  outcome: "FAILED",
  evidence_level: "observed",
  verification: "FAILED",
  settled_by_customer: false,
  cost: { state: "not_applicable", amount: null },
  ...more,
});

const report = (r: ReportRow): MonthlyReport => ({
  month: "2026-12",
  generated_at: "2026-12-08T09:00:00Z",
  totals: {
    proposed: 1,
    approved_by_person: 0,
    refused_by_person: 0,
    refused_by_policy: 0,
    succeeded: 0,
    failed: 1,
    unknown: 0,
    in_progress: 0,
    succeeded_by_evidence: { verified: 0, observed: 0, self_reported: 0 },
    invalidated: 0,
    expired: 0,
    verification_failed: 1,
  },
  cost: [],
  x402_payments: [],
  budget: null,
  rows: [r],
  more: false,
});

const brand: ReportBranding = {
  display_name: "Agency",
  logo_url: null,
  accent_color: null,
  footer_text: null,
  updated_at: "2026-12-01T09:00:00Z",
};

it.each([
  ["org A", row(1, {})],
  ["org B", row(2, { outcome: "UNKNOWN", evidence_level: null })],
])(
  "%s: a run that did not succeed never reads 'but the check did not find what was declared'",
  async (_org, r) => {
    render(
      <ClientReport
        api={{
          getReport: () => Promise.resolve(report(r)),
          getReportBranding: () => Promise.resolve(brand),
          setReportBranding: () => Promise.reject(new Error("not on this page")),
        }}
        now={() => new Date("2026-12-08T10:00:00Z")}
      />,
    );
    const tr = (await screen.findByText(r.type)).closest("tr");
    expect(tr?.textContent).not.toContain("did not find what was declared");
  },
);
