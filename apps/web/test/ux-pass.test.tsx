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
/** The declarations of the rule whose selector list is exactly `selector`, outside any @media. */
function rule(selector: string, css = file("src/styles.css")): string | null {
  const top = css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/@media[^{]*\{(?:[^{}]*\{[^}]*\})*[^}]*\}/g, "");
  for (const m of top.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const selectors = (m[1] ?? "").split(",").map((x) => x.trim());
    if (selectors.includes(selector)) return m[2] ?? "";
  }
  return null;
}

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
    window.history.replaceState(null, "", "/reports");
    render(
      <nav>
        <Link to="/reports">Report</Link> <Link to="/budgets">Budget</Link>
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
    // Tables and code blocks scroll on a narrow screen instead of widening the page.
    expect(rule("table")).toMatch(/overflow-x:\s*auto/);
    expect(rule("table")).toMatch(/width:\s*fit-content/);
    expect(rule("pre")).toMatch(/overflow-x:\s*auto/);
    // Fields keep 16px so mobile Safari does not zoom on focus.
    expect(rule("select")).not.toBeNull();
    expect(rule('input:not([type="checkbox"]):not([type="radio"])')).toMatch(/font:\s*400 16px/);
    // The banner style is for the page's own notice only, not a note inside a receipt.
    expect(rule('[role="note"]')).not.toMatch(/background:\s*var\(--warn\)/);
    expect(rule('#root > [role="note"]')).toMatch(/background:\s*var\(--warn\)/);
    // Text outside <main> (loading, a public receipt's states) is not flush with the edge.
    // ...but the page's notice stays full width and an alert keeps its own vertical padding.
    expect(rule("#root > p")).toBeNull();
    expect(rule('#root > p:not([role="note"])')).toMatch(/padding-inline:\s*20px/);
    expect(rule('#root > p:not([role="note"])')).not.toMatch(/padding:/);
    // A wrapped button label keeps room around it.
    expect(rule("button")).toMatch(/line-height:\s*1\.2/);
    // Printing shows whole tables and no navigation.
    expect(css).toMatch(/@media print\s*\{[\s\S]*display:\s*table[\s\S]*\.lr-app-banner/);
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
    await screen.findByText("2026-12, counted at 28 Dec 2026, 12:00 UTC.");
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
    expect(screen.getByRole("link", { name: "Budget" }).getAttribute("href")).toBe("/budgets");
    fireEvent.change(screen.getByLabelText("Month (UTC)"), { target: { value: "2026-11" } });
    await screen.findByText("2026-11, counted at 28 Nov 2026, 12:00 UTC.");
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

  it("only the navigation link of the page is marked current, not the name of the app", () => {
    window.history.replaceState(null, "", "/approvals");
    render(
      <header>
        <Link to="/approvals" current={false}>
          Levyrail
        </Link>
        <nav>
          <Link to="/approvals">Approvals</Link>
        </nav>
      </header>,
    );
    expect(screen.getByRole("link", { name: "Levyrail" }).hasAttribute("aria-current")).toBe(false);
    expect(screen.getByRole("link", { name: "Approvals" }).getAttribute("aria-current")).toBe(
      "page",
    );
    expect(file("src/App.tsx")).toContain(
      '<Link to={OVERVIEW_PATH} current={false} className="lr-brand">',
    );
  });

  it("a chosen month stays chosen when the list moves on to a new month", async () => {
    let now = new Date("2026-12-31T23:59:00Z");
    const asked: (string | undefined)[] = [];
    const api = {
      getReport: (m?: string) => {
        asked.push(m);
        return Promise.resolve(report(m ?? "2026-12"));
      },
    };
    const { rerender } = render(<Report api={api} now={() => now} />);
    await screen.findByText("2026-12, counted at 28 Dec 2026, 12:00 UTC.");
    fireEvent.change(screen.getByLabelText("Month (UTC)"), { target: { value: "2026-01" } });
    await screen.findByText("2026-01, counted at 28 Jan 2026, 12:00 UTC.");
    now = new Date("2027-01-01T00:01:00Z");
    rerender(<Report api={api} now={() => now} />);
    await screen.findByRole("option", { name: "2027-01" });
    expect(screen.getByLabelText<HTMLSelectElement>("Month (UTC)").value).toBe("2026-01");
    expect(document.body.textContent).toContain("2026-01, counted");
  });

  it("a refresh that works leaves the focus where it was", async () => {
    const chat: ChatApi = {
      createChatLink: () => Promise.reject(new Error("unused")),
      listChatIdentities: () => Promise.resolve({ identities: [] }),
      confirmChatIdentity: () => Promise.reject(new Error("unused")),
      revokeChatIdentity: () => Promise.reject(new Error("unused")),
    };
    render(<ChatAccounts api={chat} />);
    await screen.findByText("No chat accounts linked.");
    const refresh = screen.getByRole("button", { name: "Refresh the list" });
    refresh.focus();
    fireEvent.click(refresh);
    await new Promise((r) => setTimeout(r, 0));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Refresh the list" }));
  });
});
