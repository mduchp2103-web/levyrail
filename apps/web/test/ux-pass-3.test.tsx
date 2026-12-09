import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import { ClientReport } from "../src/ClientReport.js";
import { createFakeClient } from "../src/dev/fake-client.js";
import type { ReportBranding } from "../src/branding.js";
import type { MonthlyReport, ReportApi } from "../src/report.js";

afterEach(cleanup);

describe("the dev fake serves a sample month (local preview of /report and /report/client)", () => {
  it("answers the month asked, with rows that show every outcome and evidence word", async () => {
    const r = await createFakeClient().request<MonthlyReport>("GET", "/v1/report?month=2026-11");
    expect(r.month).toBe("2026-11");
    expect(r.rows.map((x) => x.evidence_level)).toEqual(
      expect.arrayContaining(["verified", "observed", "self_reported", null]),
    );
    expect(r.rows.some((x) => x.cost.state === "pending")).toBe(true);
    expect(r.rows.some((x) => x.settled_by_customer)).toBe(true);
    // Money stays strings (hard rule 1).
    for (const c of r.cost) expect(typeof c.metered_micros).toBe("string");
  });

  it("lists rows newest first, as the API does (api-spec §4.12)", async () => {
    const r = await createFakeClient().request<MonthlyReport>("GET", "/v1/report?month=2026-11");
    const times = r.rows.map((x) => x.created_at);
    expect(times).toEqual([...times].sort().reverse());
  });

  it("refuses a month that is not YYYY-MM, as the API does", async () => {
    await expect(
      createFakeClient().request("GET", "/v1/report?month=2026-13"),
    ).rejects.toMatchObject({ problem: { status: 400, code: "validation_failed" } });
    await expect(createFakeClient().request("GET", "/v1/report?month=x")).rejects.toBeInstanceOf(
      ApiProblem,
    );
  });
});

describe("the client page when there is nothing to print", () => {
  const api = (
    branding: ReportBranding | null | Error,
  ): ReportApi & {
    getReportBranding: () => Promise<ReportBranding | null>;
    setReportBranding: () => Promise<ReportBranding>;
  } => ({
    getReport: () => new Promise(() => undefined),
    getReportBranding: () =>
      branding instanceof Error ? Promise.reject(branding) : Promise.resolve(branding),
    setReportBranding: () => Promise.reject(new Error("unused")),
  });

  it.each([
    ["no branding saved", null, /No branding is saved yet/],
    [
      "no branding route",
      new ApiProblem({ status: 404, code: "not_found" }),
      /not available on this server yet/,
    ],
    ["a failed read", new TypeError("offline"), /Could not load the client version/],
  ] as const)("%s: only the way back, no month picker or print hint", async (_, b, text) => {
    render(<ClientReport api={api(b)} />);
    await screen.findByText(text);
    expect(screen.getByRole("link", { name: "Back to the report" })).toBeTruthy();
    expect(screen.queryByLabelText("Month (UTC)")).toBeNull();
    expect(screen.queryByText(/Print this page/)).toBeNull();
  });
});

describe("the client page's rows read as words a client knows", () => {
  const branding: ReportBranding = {
    display_name: "Agency A",
    logo_url: null,
    accent_color: null,
    footer_text: null,
    updated_at: "2026-12-01T09:00:00Z",
  };
  const fake = createFakeClient();
  const api = {
    getReport: (m?: string) =>
      fake.request<MonthlyReport>("GET", `/v1/report?month=${m ?? "2026-12"}`),
    getReportBranding: () => Promise.resolve(branding),
    setReportBranding: () => Promise.reject(new Error("unused")),
  };
  const cellsOf = async (time: string) => {
    const cell = await screen.findByText(time);
    return [...(cell.closest("tr") as HTMLElement).querySelectorAll("td")].map(
      (c) => c.textContent,
    );
  };
  const DEC = () => new Date("2026-12-09T12:00:00Z");

  it("says who decided, in words, not the policy codes", async () => {
    render(<ClientReport api={api} now={DEC} />);
    expect((await cellsOf("2026-12-02 09:14"))[4]).toBe("Approved by a person");
    expect((await cellsOf("2026-12-08 13:30"))[4]).toBe("Refused by a person");
    expect((await cellsOf("2026-12-09 10:00"))[4]).toBe("Refused by policy");
    expect(document.body.textContent).not.toMatch(/REQUIRE_APPROVAL|DENY|ALLOW/);
  });

  it("an action the policy allowed, and one still waiting, say so", async () => {
    const base = await fake.request<MonthlyReport>("GET", "/v1/report?month=2026-12");
    const first = base.rows[0];
    if (first === undefined) throw new Error("the sample has rows");
    const rows = [
      {
        ...first,
        action_id: "00000000-0000-4000-8000-0000000004a1",
        policy_decision: "ALLOW" as const,
        approval: null,
        created_at: "2026-12-10T08:00:00Z",
      },
      {
        ...first,
        action_id: "00000000-0000-4000-8000-0000000004a2",
        approval: "waiting" as const,
        outcome: null,
        created_at: "2026-12-11T08:00:00Z",
      },
    ];
    render(
      <ClientReport
        api={{ ...api, getReport: () => Promise.resolve({ ...base, rows }) }}
        now={DEC}
      />,
    );
    expect((await cellsOf("2026-12-10 08:00"))[4]).toBe("Allowed by policy");
    expect((await cellsOf("2026-12-11 08:00"))[4]).toBe("Waiting for a person");
  });

  it("never claims a person is waiting when no approval is recorded, and a person's answer wins", async () => {
    const base = await fake.request<MonthlyReport>("GET", "/v1/report?month=2026-12");
    const first = base.rows[0];
    if (first === undefined) throw new Error("the sample has rows");
    const at = (n: number, more: Partial<MonthlyReport["rows"][number]>) => ({
      ...first,
      action_id: `00000000-0000-4000-8000-0000000005a${String(n)}`,
      created_at: `2026-12-1${String(n)}T08:00:00Z`,
      ...more,
    });
    const rows = [
      at(1, { policy_decision: "REQUIRE_APPROVAL", approval: null }),
      at(2, { policy_decision: "ALLOW", approval: "refused" }),
      at(3, { policy_decision: "DENY", approval: "approved" }),
    ];
    render(
      <ClientReport
        api={{ ...api, getReport: () => Promise.resolve({ ...base, rows }) }}
        now={DEC}
      />,
    );
    expect((await cellsOf("2026-12-11 08:00"))[4]).toBe("Needed a person; no answer recorded");
    expect((await cellsOf("2026-12-12 08:00"))[4]).toBe("Refused by a person");
    expect((await cellsOf("2026-12-13 08:00"))[4]).toBe("Approved by a person");
  });
});

describe("the client page in print", () => {
  it("fits its tables to the page: full width, smaller type and tighter cells", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const css = readFileSync(join(import.meta.dirname, "..", "src", "styles.css"), "utf8");
    const print = css.slice(css.lastIndexOf("@media print {"));
    expect(print).toMatch(/\.client-report \{\s*font-size: 10pt;/);
    expect(print).toMatch(/\.client-report table \{\s*width: 100%;/);
    expect(print).toMatch(/\.client-report th,\s*\.client-report td \{\s*padding: 4px 6px;/);
  });
});
