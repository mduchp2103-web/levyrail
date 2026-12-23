// Tables on a phone (375×812 walk): no table may scroll sideways without a cue, so every data
// table of /reports, /approvals and a receipt's cost stacks at 640px and below, each value under
// its column's name. A stacked cell shows its `data-label`, so each one must be the header text of
// its own column. Two tenants (rule 16): each org's own rows, none of the other's.
import { cleanup, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ActionQueue } from "../src/ActionQueue.js";
import { createFakeApi } from "../src/fake-api.js";
import { ReceiptPage } from "../src/Receipt.js";
import { Report } from "../src/Report.js";
import type { MonthlyReport } from "../src/report.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, SITE_A, SITE_B, twoOrgs } from "./fixtures.js";

afterEach(cleanup);

/** Every body cell's label is the header text of its column; none is empty. */
function expectLabelsMatchHeaders(table: HTMLElement) {
  const headers = [...table.querySelectorAll("thead th")].map((th) => th.textContent.trim());
  expect(headers.length).toBeGreaterThan(0);
  const rows = [...table.querySelectorAll("tbody tr")];
  expect(rows.length).toBeGreaterThan(0);
  let cells = 0;
  for (const tr of rows) {
    [...tr.children].forEach((cell, i) => {
      if (cell.tagName !== "TD" || cell.classList.contains("lr-table-empty")) return;
      cells += 1;
      const label = cell.getAttribute("data-label");
      expect(label, `cell ${String(i)} of ${table.className}`).toBeTruthy();
      expect(label).toBe(headers[i]);
    });
  }
  expect(cells).toBeGreaterThan(0);
}

function report(org: "a" | "b"): MonthlyReport {
  return {
    month: "2026-12",
    generated_at: "2026-12-28T12:00:00Z",
    totals: {
      proposed: 1,
      approved_by_person: 1,
      refused_by_person: 0,
      refused_by_policy: 0,
      succeeded: 1,
      failed: 0,
      unknown: 0,
      in_progress: 0,
      succeeded_by_evidence: { verified: 1, observed: 0, self_reported: 0 },
    },
    cost: [
      {
        currency: org === "a" ? "EUR" : "PLN",
        metered_micros: "2500000",
        self_reported_micros: "0",
        measured_micros: "2500000",
        reconciled_micros: "0",
        pending_actions: 1,
      },
    ],
    x402_payments: [
      {
        network: org === "a" ? "base" : "base-sepolia",
        asset: `0x${(org === "a" ? "a" : "b").repeat(40)}`,
        amount: "1000000",
        payments: 2,
      },
    ],
    budget: null,
    rows: [
      {
        action_id: `00000000-0000-4000-8000-0000000000${org}1`,
        created_at: "2026-12-03T10:00:00Z",
        type: `http.request.${org}`,
        target: `api.${org}.example.test`,
        agent_name: `agent-${org}`,
        policy_decision: "REQUIRE_APPROVAL",
        approval: "approved",
        outcome: "SUCCEEDED",
        evidence_level: "verified",
        settled_by_customer: false,
        cost: { state: "pending", amount: null },
      },
    ],
    more: false,
  };
}

describe("/reports: every table stacks on a phone, each value under its column's name", () => {
  it.each(["a", "b"] as const)("org %s", async (org) => {
    const now = () => new Date("2026-12-08T23:30:00Z");
    render(<Report api={{ getReport: () => Promise.resolve(report(org)) }} now={now} />);
    await screen.findByTestId("report-summary");
    const other = org === "a" ? "b" : "a";
    expect(screen.queryByText(`agent-${other}`)).toBeNull();

    const cost = screen.getByRole("table", { name: "Cost" });
    expect(cost.classList.contains("report-cost")).toBe(true);
    expectLabelsMatchHeaders(cost);

    const actions = screen.getByRole("table", { name: "Each action" });
    expect(actions.classList.contains("lr-table--stack")).toBe(true);
    expectLabelsMatchHeaders(actions);

    const x402 = screen.getByRole("table", { name: "Payments made by your agent (x402)" });
    expect(x402.classList.contains("report-x402")).toBe(true);
    expect(x402.textContent).toContain(org === "a" ? "base" : "base-sepolia");
    expectLabelsMatchHeaders(x402);
  });

  it("report.css stacks the x402 table at 640px and below, as the cost table", () => {
    const css = readFileSync(join(import.meta.dirname, "..", "src", "report.css"), "utf8").replace(
      /\/\*[^]*?\*\//g,
      "",
    );
    const phone = [...css.matchAll(/@media screen and \(max-width: 640px\) \{([^]*?)\n\}/g)]
      .map((m) => m[1])
      .join("\n");
    expect(phone).toMatch(/\.report-x402 thead[^{]*\{[^}]*clip-path: inset\(50%\)/);
    expect(phone).toMatch(/\.report-x402 tr[^{]*\{[^}]*display: block/);
    expect(phone).toMatch(/\.report-x402 td::before[^{]*\{[^}]*content: attr\(data-label\)/);
  });
});

describe("/approvals: the queue stacks as cards, each value under its column's name", () => {
  it.each([
    [ORG_A, SITE_A, SITE_B],
    [ORG_B, SITE_B, SITE_A],
  ])("org %s", async (org, site, otherSite) => {
    const api = createFakeApi(twoOrgs());
    api.signInAs(org);
    render(<ActionQueue api={api} />);
    await screen.findByText(site, { selector: "td" });
    expect(screen.queryByText(otherSite)).toBeNull();
    const table = screen.getByRole("table");
    expect(table.classList.contains("cards")).toBe(true);
    expectLabelsMatchHeaders(table);
  });
});

describe("receipt: the cost table stacks as cards, each value under its column's name", () => {
  it.each([
    [ORG_A, ACTION_A1],
    [ORG_B, ACTION_B1],
  ])("org %s", async (org, id) => {
    const fake = createFakeApi(twoOrgs());
    fake.signInAs(org);
    const setPublication = () => Promise.reject(new Error("not asked in this test"));
    render(<ReceiptPage api={{ ...fake, setPublication }} id={id} />);
    await screen.findByRole("region", { name: "Cost" });
    const table = screen.getByRole("table", { name: "Cost" });
    expect(table.classList.contains("cards")).toBe(true);
    expectLabelsMatchHeaders(table);
  });
});
