import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReportBranding } from "../src/branding.js";
import { ClientReport } from "../src/ClientReport.js";
import type { MonthlyReport, ReportRow } from "../src/report.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.title = "Levyrail";
});

const DEC_8 = () => new Date("2026-12-08T23:30:00Z");

const row = (n: number, more: Partial<ReportRow>): ReportRow => ({
  action_id: `00000000-0000-4000-8000-00000000000${String(n)}`,
  created_at: "2026-12-03T10:00:00Z",
  type: `type.${String(n)}`,
  target: "site.example",
  agent_name: "agent",
  policy_decision: "ALLOW",
  approval: null,
  outcome: "SUCCEEDED",
  evidence_level: "verified",
  settled_by_customer: false,
  cost: { state: "pending", amount: null },
  ...more,
});

/** Two orgs with different figures: each page shows only its own in the summary. */
function report(org: "a" | "b"): MonthlyReport {
  const a = org === "a";
  return {
    month: "2026-12",
    generated_at: "2026-12-08T12:00:00Z",
    totals: {
      proposed: a ? 210 : 9,
      approved_by_person: 0,
      refused_by_person: 0,
      refused_by_policy: 0,
      succeeded: a ? 200 : 3,
      failed: 0,
      unknown: 0,
      in_progress: 0,
      succeeded_by_evidence: a
        ? { verified: 199, observed: 1, self_reported: 0 }
        : { verified: 0, observed: 0, self_reported: 3 },
    },
    cost: [
      {
        currency: a ? "EUR" : "PLN",
        metered_micros: "0",
        self_reported_micros: "0",
        measured_micros: a ? "2500000" : "4000000",
        reconciled_micros: "0",
        pending_actions: a ? 2 : 0,
      },
    ],
    x402_payments: [],
    budget: a
      ? {
          budget_id: "00000000-0000-4000-8000-0000000000b1",
          currency: "EUR",
          period: { start: "2026-12-01T00:00:00Z", end: "2027-01-01T00:00:00Z" },
          limit_micros: "100000000",
          spent_micros: "2500000",
          held_micros: "500000",
          available_micros: "97000000",
          blocked: false,
          blocked_reason: null,
        }
      : null,
    rows: a
      ? [
          row(1, {}),
          row(2, { evidence_level: "observed" }),
          row(3, { evidence_level: "self_reported" }),
          row(4, { outcome: "FAILED", evidence_level: null }),
        ]
      : [row(5, { evidence_level: "self_reported" })],
    more: false,
  };
}

const brand = (org: "a" | "b"): ReportBranding => ({
  display_name: org === "a" ? "Agency A" : "Agency B",
  logo_url: null,
  accent_color: null,
  footer_text: null,
  updated_at: "2026-12-01T09:00:00Z",
});

const api = (org: "a" | "b") => ({
  getReport: () => Promise.resolve(report(org)),
  getReportBranding: () => Promise.resolve(brand(org)),
  setReportBranding: () => Promise.reject(new Error("not on this page")),
});

const ready = () =>
  screen.findByRole("heading", { level: 1, name: (name) => name !== "Client report" });
const tile = (label: string) =>
  within(screen.getByTestId("client-summary")).getByText(label).closest(".client-tile")
    ?.textContent;
function pill(type: string, column: number): string | undefined {
  const cells = within(screen.getByText(type).closest("tr") as HTMLElement).getAllByRole("cell");
  return cells[column]?.querySelector(".lr-badge")?.className;
}

describe("the client report's summary, print button and pills", () => {
  it("puts org A's summary first, and B's page shows B's figures only", async () => {
    const { unmount } = render(<ClientReport api={api("a")} now={DEC_8} />);
    await ready();
    const summary = screen.getByTestId("client-summary");
    const table = screen.getByRole("table", { name: "Each action" });
    // The summary comes before the actions table in the page.
    expect(summary.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(tile("Actions")).toContain("210");
    // 199 of 200 is not rounded up to 100 %.
    expect(tile("Verified")).toContain("199 of 200");
    expect(tile("Verified")).toContain("99 %");
    expect(tile("Measured")).toContain("2.50 EUR + 2 pending");
    expect(tile("Budget this month")).toContain("97.00 EUR available");
    unmount();

    render(<ClientReport api={api("b")} now={DEC_8} />);
    await ready();
    expect(tile("Actions")).toContain("9");
    expect(tile("Verified")).toContain("0 of 3");
    expect(tile("Measured")).toContain("4.00 PLN");
    expect(screen.getByTestId("client-summary").textContent).not.toMatch(/EUR|210|Budget/);
  });

  it("says so when nothing succeeded, never 0 % of nothing", async () => {
    const none = {
      ...api("b"),
      getReport: () => {
        const r = report("b");
        return Promise.resolve({
          ...r,
          totals: {
            ...r.totals,
            succeeded: 0,
            succeeded_by_evidence: { verified: 0, observed: 0, self_reported: 0 },
          },
        });
      },
    };
    render(<ClientReport api={none} now={DEC_8} />);
    await ready();
    expect(tile("Verified")).toContain("no action succeeded");
    expect(tile("Verified")).not.toMatch(/%/);
  });

  it("prints through the browser's dialog from one button, Back apart from it", async () => {
    const print = vi.spyOn(window, "print").mockImplementation(() => undefined);
    render(<ClientReport api={api("a")} now={DEC_8} />);
    await ready();
    const button = screen.getByRole("button", { name: "Print / Save as PDF" });
    fireEvent.click(button);
    expect(print).toHaveBeenCalledTimes(1);
    const back = screen.getByRole("link", { name: "Back to the report" });
    expect(back.closest(".client-controls-end")).toBeNull();
    expect(button.closest(".client-controls-end")).not.toBeNull();
    // Both sit in the part that is not printed.
    expect(button.closest(".screen-only")).not.toBeNull();
    expect(back.closest(".screen-only")).not.toBeNull();
  });

  it("shows outcome and evidence as pills: only an independent read is green", async () => {
    render(<ClientReport api={api("a")} now={DEC_8} />);
    await ready();
    expect(pill("type.1", 6)).toContain("lr-badge--success");
    expect(pill("type.2", 6)).toContain("lr-badge--info");
    expect(pill("type.3", 6)).toContain("lr-badge--neutral");
    // An executor's success is not verification (hard rule 6): never green.
    expect(pill("type.1", 5)).toContain("lr-badge--info");
    expect(pill("type.4", 5)).toContain("lr-badge--danger");
    expect(pill("type.4", 6)).toBeUndefined();
  });

  it("right-aligns the cost column, and prints on an A4 portrait page", async () => {
    render(<ClientReport api={api("a")} now={DEC_8} />);
    await ready();
    const cells = within(screen.getByText("type.1").closest("tr") as HTMLElement).getAllByRole(
      "cell",
    );
    expect(cells.at(-1)?.getAttribute("data-align")).toBe("end");
    const css = readFileSync(join(import.meta.dirname, "..", "src", "client-report.css"), "utf8");
    expect(css).toMatch(/@page client-report \{\s*size: A4 portrait;/);
    expect(css).toMatch(/body:has\(\.client-report\) \{\s*page: client-report;/);
  });

  it("stacks both tables on a phone, each value under its column's name", async () => {
    render(<ClientReport api={api("a")} now={DEC_8} />);
    await ready();
    const actions = screen.getByRole("table", { name: "Each action" });
    expect(actions.className).toContain("lr-table--stack");
    const outcome = within(screen.getByText("type.4").closest("tr") as HTMLElement).getAllByRole(
      "cell",
    )[5];
    expect(outcome?.getAttribute("data-label")).toBe("Outcome");
    const eur = within(screen.getByRole("table", { name: "Cost" }))
      .getByRole("rowheader", { name: "EUR" })
      .closest("tr") as HTMLElement;
    expect(
      within(eur)
        .getAllByRole("cell")
        .map((c) => c.getAttribute("data-label")),
    ).toEqual([
      "Checked against a provider's bill",
      "Self-reported",
      "Measured",
      "Actions with cost still pending",
    ]);
  });

  it("puts a row's amount on its own line and its kind under it", async () => {
    const metered = {
      ...api("a"),
      getReport: () =>
        Promise.resolve({
          ...report("a"),
          rows: [
            row(7, {
              cost: {
                state: "reconciled",
                amount: { amount_micros: "420000", currency: "EUR", self_reported_micros: "0" },
              },
            }),
          ],
        }),
    };
    render(<ClientReport api={metered} now={DEC_8} />);
    await ready();
    const cost = within(screen.getByText("type.7").closest("tr") as HTMLElement)
      .getAllByRole("cell")
      .at(-1) as HTMLElement;
    expect(cost.querySelector(".client-amount")?.textContent).toBe("0.42 EUR");
    expect(cost.querySelector(".client-sub")?.textContent).toBe(
      "checked against a provider's bill",
    );
  });

  it("the legend says the words are how outcomes were recorded, and names nobody (C9, #1654)", async () => {
    render(<ClientReport api={api("a")} now={DEC_8} />);
    await ready();
    const legend = screen.getByTestId("evidence-legend").textContent;
    expect(legend).toContain(
      "These words describe how each outcome was recorded; they are not an audit.",
    );
    expect(legend).not.toContain("Agency A");
  });
});
