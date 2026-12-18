// C12's nit on #1731: the "Client version" line stood 36px tall on a phone, because the link carried
// the standalone 44px target (`a.go`). It now sits at the end of its sentence and keeps the body's
// line height, as a link inside a sentence does. Two workspaces (rule 16) see the same line.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Report } from "../src/Report.js";
import type { MonthlyReport } from "../src/report.js";

afterEach(cleanup);

const report = (org: "a" | "b"): MonthlyReport => ({
  month: "2026-12",
  generated_at: "2026-12-28T12:00:00Z",
  totals: {
    proposed: org === "a" ? 1 : 0,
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

describe("the client-version link sits in its sentence", () => {
  for (const org of ["a", "b"] as const)
    it(`workspace ${org}: the link has no standalone class and follows its text`, async () => {
      render(
        <Report
          api={{ getReport: () => Promise.resolve(report(org)) }}
          now={() => new Date("2026-12-08T23:30:00Z")}
          branding={{
            getReportBranding: () => Promise.resolve(null),
            setReportBranding: () => Promise.reject(new Error("unused")),
          }}
        />,
      );
      const link = await screen.findByRole("link", { name: "Client version" });
      expect(link.hasAttribute("class")).toBe(false);
      expect(link.parentElement?.textContent).toBe(
        "This month under your name, to print or save as a PDF: Client version",
      );
    });
});
