import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { ApiProblem, createApiClient } from "../src/api.js";
import type { BrandingApi, ReportBranding } from "../src/branding.js";
import { CLIENT_REPORT_PATH, ClientReport } from "../src/ClientReport.js";
import type { MonthlyReport, ReportApi, ReportRow } from "../src/report.js";

afterEach(() => {
  cleanup();
  document.title = "Levyrail";
});

const row = (n: number, agent: string, more: Partial<ReportRow> = {}): ReportRow => ({
  action_id: `00000000-0000-4000-8000-00000000000${String(n)}`,
  created_at: "2026-12-03T10:00:00Z",
  type: "wordpress.post.publish",
  target: `${agent}.example`,
  agent_name: agent,
  policy_decision: "REQUIRE_APPROVAL",
  approval: "approved",
  outcome: "SUCCEEDED",
  evidence_level: "verified",
  settled_by_customer: false,
  cost: {
    state: "metered",
    amount: { amount_micros: "1500000", currency: "EUR", self_reported_micros: "0" },
  },
  ...more,
});

function report(month: string, org: "a" | "b"): MonthlyReport {
  const a = org === "a";
  return {
    month,
    generated_at: `${month}-28T12:00:00Z`,
    totals: {
      proposed: a ? 7 : 31337,
      approved_by_person: 3,
      refused_by_person: 1,
      refused_by_policy: 2,
      succeeded: 4,
      failed: 1,
      unknown: 1,
      in_progress: 1,
      succeeded_by_evidence: { verified: 2, observed: 1, self_reported: 1 },
    },
    cost: [
      {
        currency: a ? "EUR" : "PLN",
        metered_micros: "2500001",
        self_reported_micros: "1",
        measured_micros: "2500000",
        reconciled_micros: "1000000",
        pending_actions: 2,
      },
    ],
    x402_payments: a
      ? [
          {
            network: "eip155:8453",
            asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
            amount: "123456789012345678901234567890",
            payments: 3,
          },
        ]
      : [],
    budget:
      month === "2026-12" && a
        ? {
            budget_id: "00000000-0000-4000-8000-0000000000b1",
            currency: "EUR",
            period: { start: "2026-12-01T00:00:00Z", end: "2027-01-01T00:00:00Z" },
            limit_micros: "100000000",
            spent_micros: "2500001",
            held_micros: "500000",
            available_micros: "96999999",
            blocked: false,
            blocked_reason: null,
          }
        : null,
    rows: a
      ? [
          row(1, "agent-a", { cost: { state: "pending", amount: null } }),
          row(2, "agent-a", { evidence_level: "self_reported", type: "http.self" }),
          row(3, "agent-a", { evidence_level: "observed", type: "http.observed" }),
          row(4, "agent-a", { outcome: "UNKNOWN", evidence_level: null, type: "http.unknown" }),
        ]
      : [
          row(5, "agent-b", {
            cost: {
              state: "metered",
              amount: { amount_micros: "1500000", currency: "PLN", self_reported_micros: "0" },
            },
          }),
        ],
    more: false,
  };
}

const BRAND: Record<"a" | "b", ReportBranding> = {
  a: {
    display_name: "Agency A",
    logo_url: "https://a.example/logo.png",
    accent_color: "#0a7b3e",
    footer_text: "Agency A, Main Street 1",
    updated_at: "2026-12-01T09:00:00Z",
  },
  b: {
    display_name: "Agency B",
    logo_url: "https://b.example/logo.png",
    accent_color: null,
    footer_text: null,
    updated_at: "2026-12-01T09:00:00Z",
  },
};

type Api = ReportApi & BrandingApi;
function fake(
  org: "a" | "b",
  change: Partial<Api> = {},
  brand: ReportBranding | null = BRAND[org],
): Api {
  return {
    getReport: (month) => Promise.resolve(report(month ?? "2026-12", org)),
    getReportBranding: () => Promise.resolve(brand),
    setReportBranding: () => Promise.reject(new Error("not on this page")),
    ...change,
  };
}
const DEC_8 = () => new Date("2026-12-08T23:30:00Z");
const text = () => document.body.textContent;
const ready = () =>
  screen.findByRole("heading", { level: 1, name: (name) => name !== "Client report" });
const cells = (type: string) =>
  within(screen.getByText(type).closest("tr") as HTMLElement)
    .getAllByRole("cell")
    .map((c) => c.textContent);

describe("the client version of the report (F3 §2, §6)", () => {
  // A rendering check: each org's fake answers with its own data (isolation itself is the API's,
  // tested there); the page must print what it is given and nothing else.
  it("prints org A's name, logo and numbers and nothing of org B; B's page prints B's", async () => {
    const proposed = () =>
      (screen.getByText("Proposed").closest("div") as HTMLElement).querySelector("dd")?.textContent;
    render(<ClientReport api={fake("a")} now={DEC_8} />);
    expect((await ready()).textContent).toBe("Agency A");
    const logo = screen.getByRole("img", { name: "Agency A logo" });
    expect(logo.getAttribute("src")).toBe("https://a.example/logo.png");
    expect(proposed()).toBe("7");
    expect(text()).toContain("2.50 EUR");
    expect(text()).not.toMatch(/Agency B|agent-b|31337|PLN|b\.example/);
    cleanup();

    render(<ClientReport api={fake("b")} now={DEC_8} />);
    expect((await ready()).textContent).toBe("Agency B");
    expect(proposed()).toBe("31337");
    expect(text()).not.toMatch(/Agency A|agent-a|a\.example|EUR/);
  });

  it("never names Levyrail: not in the page, its attributes, the tab title or the legend", async () => {
    render(<ClientReport api={fake("a")} now={DEC_8} />);
    await ready();
    await screen.findByText(/Budget this month/);
    expect(document.body.innerHTML).not.toMatch(/levyrail/i);
    expect(document.title).toBe("Agency A, report 2026-12");
    expect(document.title).not.toMatch(/levyrail/i);
  });

  it("the tab title is neutral while loading and when no branding can be shown", async () => {
    const api = fake("a", { getReportBranding: () => new Promise(() => undefined) });
    render(<ClientReport api={api} now={DEC_8} />);
    await screen.findByText("Loading the client version…");
    expect(document.title).toBe("Report 2026-12");
    cleanup();
    render(<ClientReport api={fake("a", {}, null)} now={DEC_8} />);
    await screen.findByText(/No branding is saved yet/);
    expect(document.title).toBe("Report 2026-12");
  });

  it("prints the generated time once, as a date and time in UTC", async () => {
    render(<ClientReport api={fake("a")} now={DEC_8} />);
    await ready();
    expect(text()).toContain("Generated 2026-12-28 12:00 UTC.");
    expect(text()).not.toMatch(/Z UTC/);
  });

  it("an amount beside pending actions says pending is still to come, so it never reads as a total", async () => {
    render(<ClientReport api={fake("a")} now={DEC_8} />);
    await ready();
    const eur = within(screen.getByRole("table", { name: "Cost" }))
      .getByRole("rowheader", { name: "EUR" })
      .closest("tr") as HTMLElement;
    const [checked, self, measured] = within(eur)
      .getAllByRole("cell")
      .map((c) => c.textContent);
    expect(checked).toBe("1.00 EUR + 2 pending");
    expect(self).toBe("0.000001 EUR + 2 pending");
    expect(measured).toBe("2.50 EUR + 2 pending");
  });

  it("puts the tab title back when the page is left", async () => {
    const { unmount } = render(<ClientReport api={fake("a")} now={DEC_8} />);
    await ready();
    unmount();
    expect(document.title).toBe("Levyrail");
  });

  it("an unknown cost reads pending, never 0", async () => {
    render(<ClientReport api={fake("a")} now={DEC_8} />);
    await ready();
    expect(cells("wordpress.post.publish").at(-1)).toBe("pending");
    const eur = within(screen.getByRole("table", { name: "Cost" }))
      .getByRole("rowheader", { name: "EUR" })
      .closest("tr") as HTMLElement;
    expect(within(eur).getAllByRole("cell").at(-1)?.textContent).toBe("2");
  });

  it("keeps the three evidence words apart, and a self-reported success never reads verified", async () => {
    render(<ClientReport api={fake("a")} now={DEC_8} />);
    await ready();
    expect(text()).toContain("2 verified, 1 observed, 1 self-reported");
    const self = cells("http.self");
    expect(self).toContain("self-reported");
    expect(self.join(" ")).not.toMatch(/verified/i);
    expect(cells("http.observed")).toContain("observed");
    expect(cells("http.unknown")).toContain("none");
    const legend = screen.getByTestId("evidence-legend").textContent;
    expect(legend).toMatch(/Verified:.*independent read/);
    expect(legend).toMatch(/Observed:.*read-only check/);
    expect(legend).toMatch(/Self-reported:.*not checked/);
    expect(legend).toMatch(/they are not an audit\./);
  });

  it("prints that an outcome was settled by the customer, but never the note", async () => {
    const settled = {
      ...row(6, "agent-a", { outcome: "SUCCEEDED", evidence_level: "self_reported" }),
      settled_by_customer: true,
      note: "Called Jan Kowalski on +48 600 000 000",
    } as ReportRow;
    const api = fake("a", {
      getReport: (m) => Promise.resolve({ ...report(m ?? "2026-12", "a"), rows: [settled] }),
    });
    render(<ClientReport api={api} now={DEC_8} />);
    await ready();
    expect(text()).toContain("Succeeded (settled by the customer, self-reported)");
    expect(text()).not.toMatch(/Kowalski|\+48/);
  });

  it("prints the footer as text, with the fixed line under it", async () => {
    const api = fake("a", {}, { ...BRAND.a, footer_text: "<script>alert(1)</script>\nline 2" });
    const { container } = render(<ClientReport api={api} now={DEC_8} />);
    await ready();
    expect(text()).toContain("<script>alert(1)</script>");
    expect(container.querySelector("script")).toBeNull();
    expect(screen.getByTestId("client-footer").textContent).toContain(
      "Generated from the action records of this account. Not an invoice or a tax document.",
    );
  });

  it("uses the accent colour, and a stored value that is not #rrggbb is left out", async () => {
    render(<ClientReport api={fake("a")} now={DEC_8} />);
    const style = () => screen.getByTestId("client-report").style.getPropertyValue("--accent");
    await ready();
    expect(style()).toBe("#0a7b3e");
    cleanup();
    render(
      <ClientReport
        api={fake("a", {}, { ...BRAND.a, accent_color: "red;background:url(x)" })}
        now={DEC_8}
      />,
    );
    await ready();
    expect(style()).toBe("");
  });

  it("leaves out a logo that cannot be loaded, rather than a broken image", async () => {
    render(<ClientReport api={fake("a")} now={DEC_8} />);
    await ready();
    fireEvent.error(screen.getByRole("img", { name: "Agency A logo" }));
    expect(screen.queryByRole("img")).toBeNull();
    expect((await ready()).textContent).toBe("Agency A");
  });

  it("shows no logo when none is saved", async () => {
    render(<ClientReport api={fake("b", {}, { ...BRAND.b, logo_url: null })} now={DEC_8} />);
    await ready();
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("changing the month while a response is late shows the new month only", async () => {
    const late: ((r: MonthlyReport) => void)[] = [];
    const api = fake("a", {
      getReport: (m) =>
        m === "2026-12"
          ? new Promise((resolve) => late.push(resolve))
          : Promise.resolve({
              ...report(m ?? "", "a"),
              rows: [row(7, "agent-a", { type: "nov.only" })],
            }),
    });
    render(<ClientReport api={api} now={DEC_8} />);
    await screen.findByText("Loading the client version…");
    fireEvent.change(screen.getByLabelText("Month (UTC)"), { target: { value: "2026-11" } });
    await screen.findByText("nov.only");
    await act(async () => {
      late[0]?.({ ...report("2026-12", "a"), rows: [row(8, "agent-a", { type: "dec.late" })] });
      await Promise.resolve();
    });
    expect(screen.queryByText("dec.late")).toBeNull();
    expect(text()).toContain("2026-11");
  });

  it("without saved branding it says so and shows no numbers", async () => {
    render(<ClientReport api={fake("a", {}, null)} now={DEC_8} />);
    await screen.findByText(/No branding is saved yet/);
    expect(screen.getByRole("link", { name: "the report page" }).getAttribute("href")).toBe(
      "/reports",
    );
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("a server without the branding route says it is not available yet", async () => {
    const api = fake("a", {
      getReportBranding: () => Promise.reject(new ApiProblem({ status: 404, code: "not_found" })),
    });
    render(<ClientReport api={api} now={DEC_8} />);
    await screen.findByText("The client version is not available on this server yet.");
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("a failed read offers Try again", async () => {
    let calls = 0;
    const api = fake("a", {
      getReportBranding: () =>
        ++calls === 1 ? Promise.reject(new TypeError("offline")) : Promise.resolve(BRAND.a),
    });
    render(<ClientReport api={api} now={DEC_8} />);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect((await ready()).textContent).toBe("Agency A");
  });

  it("links no action page: the client has no login", async () => {
    render(<ClientReport api={fake("a")} now={DEC_8} />);
    await ready();
    const hrefs = screen.getAllByRole("link").map((l) => l.getAttribute("href"));
    expect(hrefs).toEqual(["/reports"]);
  });
});

describe("the print stylesheet and the route", () => {
  it("keeps the agency's name in ink: a pale accent cannot make it unreadable on paper", () => {
    const css = readFileSync(join(import.meta.dirname, "..", "src", "styles.css"), "utf8");
    const h1 = /\.client-head h1 \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(h1).not.toMatch(/accent/);
  });

  it("hides the screen-only controls in print", () => {
    const css = readFileSync(join(import.meta.dirname, "..", "src", "styles.css"), "utf8");
    // Only what sits inside a print block counts: each block is read up to its closing brace.
    const blocks: string[] = [];
    for (
      let at = css.indexOf("@media print {");
      at !== -1;
      at = css.indexOf("@media print {", at + 1)
    ) {
      let depth = 0;
      let end = css.indexOf("{", at);
      do {
        if (css[end] === "{") depth++;
        if (css[end] === "}") depth--;
        end++;
      } while (depth > 0 && end < css.length);
      blocks.push(css.slice(at, end));
    }
    const print = blocks.join("\n");
    expect(print).toMatch(/\.screen-only \{\s*display: none;/);
    expect(print).toMatch(/\.client-report h2 \{\s*break-after: avoid;/);
  });

  it("is reached from the report page and is drawn without the app's header", async () => {
    window.history.replaceState(null, "", "/reports");
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
    const client = createApiClient(
      (url) => {
        const path = typeof url === "string" ? url : "";
        if (path === "/v1/session")
          return Promise.resolve(
            json({
              user: { id: "u-a", display_name: "Anna", email: "anna@a.example" },
              org: { id: "org-a", name: "Client A" },
              expires_at: "2026-12-01T08:00:00Z",
              locked: false,
            }),
          );
        if (path.startsWith("/v1/report?month="))
          return Promise.resolve(json(report("2026-12", "a")));
        if (path === "/v1/report/branding") return Promise.resolve(json({ branding: BRAND.a }));
        return Promise.reject(new TypeError("not in this test"));
      },
      () => "",
    );
    render(<App client={client} humanCheck={() => Promise.reject(new Error("unused"))} />);
    fireEvent.click(await screen.findByRole("link", { name: "Client version" }));
    expect(window.location.pathname).toBe(CLIENT_REPORT_PATH);
    expect((await ready()).textContent).toBe("Agency A");
    expect(screen.queryByRole("banner")).toBeNull();
    expect(document.body.innerHTML).not.toMatch(/levyrail|Sign out|anna@a\.example/i);
  });
});
