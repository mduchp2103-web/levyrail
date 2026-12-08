import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ChatAccounts } from "../src/ChatAccounts.js";
import { Report } from "../src/Report.js";
import type { ChatApi } from "../src/notifications.js";
import type { MonthlyReport } from "../src/report.js";
import { Link } from "../src/router.js";

afterEach(cleanup);

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
const file = (path: string) => readFileSync(join(WEB, path), "utf8");

function report(month: string, budget: MonthlyReport["budget"] = null): MonthlyReport {
  return {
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
    budget,
    rows: [],
    more: false,
  };
}

describe("dashboard UX pass", () => {
  it("the link of the page shown is marked as the current page, and only it", () => {
    window.history.replaceState(null, "", "/report");
    render(
      <nav>
        <Link to="/report">Report</Link> <Link to="/budget">Budget</Link>
      </nav>,
    );
    expect(screen.getByRole("link", { name: "Report" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "Budget" }).hasAttribute("aria-current")).toBe(false);
    fireEvent.click(screen.getByRole("link", { name: "Budget" }));
    expect(screen.getByRole("link", { name: "Budget" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "Report" }).hasAttribute("aria-current")).toBe(false);
  });

  it("the stylesheet is loaded by the app and asks for nothing outside the site", () => {
    expect(file("src/main.tsx")).toContain('import "./styles.css";');
    const css = file("src/styles.css");
    expect(css).not.toMatch(/@import|url\(|https?:/);
    // Tables scroll on a narrow screen instead of widening the page.
    expect(css).toMatch(/table\s*\{[^}]*overflow-x:\s*auto/);
    // Fields keep 16px so mobile Safari does not zoom on focus.
    expect(css).toMatch(/font:\s*400 16px/);
  });

  it("the favicon is the landing's, from the site itself", () => {
    expect(file("index.html")).toContain(
      '<link rel="icon" href="/favicon.svg" type="image/svg+xml" />',
    );
    expect(file("public/favicon.svg")).toBe(
      readFileSync(join(WEB, "../../infra/landing/public/favicon.svg"), "utf8"),
    );
  });

  it("the evidence legend sits with the actions, before the cost", async () => {
    render(<Report api={{ getReport: (m) => Promise.resolve(report(m ?? "2026-12")) }} />);
    const legend = await screen.findByText(/means Levyrail checked the outcome/);
    const cost = screen.getByRole("heading", { name: "Cost" });
    expect(legend.compareDocumentPosition(cost) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("a page left open into a new UTC month offers that month", async () => {
    let now = new Date("2026-12-31T23:59:00Z");
    const api = { getReport: (m?: string) => Promise.resolve(report(m ?? "2026-12")) };
    const { rerender } = render(<Report api={api} now={() => now} />);
    await screen.findByText("2026-12, counted at 2026-12-28T12:00:00Z.");
    now = new Date("2027-01-01T00:01:00Z");
    rerender(<Report api={{ ...api }} now={() => now} />);
    await waitFor(() => {
      expect(screen.getByRole("option", { name: "2027-01" })).toBeTruthy();
    });
  });

  it("the current month with no single budget says where to look; a past month does not", async () => {
    const at = () => new Date("2026-12-08T10:00:00Z");
    const api = { getReport: (m?: string) => Promise.resolve(report(m ?? "2026-12")) };
    render(<Report api={api} now={at} />);
    await screen.findByText(/No single budget to show for this month/);
    expect(screen.getByRole("link", { name: "Budget" }).getAttribute("href")).toBe("/budget");
    fireEvent.change(screen.getByLabelText("Month (UTC)"), { target: { value: "2026-11" } });
    await screen.findByText("2026-11, counted at 2026-11-28T12:00:00Z.");
    expect(screen.queryByText(/No single budget/)).toBeNull();
  });

  it("after a refresh that fails, the focus is on the section title, not lost", async () => {
    let down = false;
    const chat: ChatApi = {
      createChatLink: () => Promise.reject(new Error("unused")),
      listChatIdentities: () =>
        down ? Promise.reject(new TypeError("network")) : Promise.resolve({ identities: [] }),
      confirmChatIdentity: () => Promise.reject(new Error("unused")),
      revokeChatIdentity: () => Promise.reject(new Error("unused")),
    };
    render(<ChatAccounts api={chat} />);
    await screen.findByText("No chat accounts linked.");
    down = true;
    fireEvent.click(screen.getByRole("button", { name: "Refresh the list" }));
    await screen.findByText(/Could not load your chat accounts/);
    await waitFor(() => {
      expect(document.activeElement?.textContent).toBe("Your chat accounts");
    });
  });
});
