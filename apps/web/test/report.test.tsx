import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { ApiProblem, createApiClient } from "../src/api.js";
import { Report, lastMonths } from "../src/Report.js";
import type { MonthlyReport, ReportApi, ReportRow } from "../src/report.js";

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

const row = (n: number, agent: string, cost: ReportRow["cost"], more: Partial<ReportRow> = {}) =>
  ({
    action_id: `00000000-0000-4000-8000-00000000000${String(n)}`,
    created_at: "2026-12-03T10:00:00Z",
    type: "http.request",
    target: "api.example.com",
    agent_name: agent,
    policy_decision: "REQUIRE_APPROVAL",
    approval: "approved",
    outcome: "SUCCEEDED",
    evidence_level: "self_reported",
    settled_by_customer: false,
    cost,
    ...more,
  }) satisfies ReportRow;

function report(month: string, org: "a" | "b"): MonthlyReport {
  return {
    month,
    generated_at: `${month}-28T12:00:00Z`,
    totals: {
      proposed: org === "a" ? 7 : 1,
      approved_by_person: 3,
      refused_by_person: 1,
      refused_by_policy: 2,
      succeeded: 4,
      failed: 1,
      unknown: 1,
      in_progress: 1,
      succeeded_by_evidence: { verified: 2, observed: 1, self_reported: 1 },
    },
    cost:
      org === "a"
        ? [
            {
              currency: "EUR",
              metered_micros: "2500001",
              self_reported_micros: "1",
              measured_micros: "2500000",
              reconciled_micros: "1000000",
              pending_actions: 2,
            },
          ]
        : [],
    x402_payments:
      org === "a"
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
      month === "2026-12" && org === "a"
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
    rows:
      org === "a"
        ? [
            row(1, "agent-a", { state: "pending", amount: null }),
            row(2, "agent-a", { state: "not_applicable", amount: null }, { outcome: null }),
            row(3, "agent-a", {
              state: "metered",
              amount: { amount_micros: "1500000", currency: "EUR", self_reported_micros: "1" },
            }),
            row(4, "agent-a", {
              state: "reconciled",
              amount: { amount_micros: "1000000", currency: "EUR", self_reported_micros: "0" },
            }),
          ]
        : [row(5, "agent-b", { state: "pending", amount: null })],
    more: false,
  };
}

function fake(org: "a" | "b", change: Partial<ReportApi> = {}) {
  const asked: (string | undefined)[] = [];
  const api: ReportApi = {
    getReport: (month) => {
      asked.push(month);
      return Promise.resolve(report(month ?? "2026-12", org));
    },
    ...change,
  };
  return { api, asked };
}
const DEC_8 = () => new Date("2026-12-08T23:30:00Z");
const text = () => document.body.textContent;
const choose = (month: string) => {
  fireEvent.change(screen.getByLabelText("Month (UTC)"), { target: { value: month } });
};
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("monthly report (api-spec §4.12, F3)", () => {
  it("asks for the current UTC month and shows the database's counts", async () => {
    const { api, asked } = fake("a");
    render(<Report api={api} now={DEC_8} />);
    await screen.findByText("2026-12, counted at 28 Dec 2026, 12:00 UTC.");
    expect(asked).toEqual(["2026-12"]);
    expect(screen.getByText("Proposed").nextSibling?.textContent).toBe("7");
    expect(text()).toContain("2 verified by an independent read, 1 observed, 1 self-reported");
  });

  it("shows one org's report only", async () => {
    render(<Report api={fake("b").api} now={DEC_8} />);
    await screen.findByText("agent-b");
    expect(text()).not.toContain("agent-a");
    expect(text()).toContain("No cost this month.");
    expect(text()).toContain("No x402 payments this month.");
  });

  it("keeps the checked, metered and self-reported figures apart, exactly", async () => {
    render(<Report api={fake("a").api} now={DEC_8} />);
    const cells = (await screen.findByRole("rowheader", { name: "EUR" })).parentElement;
    expect([...(cells?.querySelectorAll("td") ?? [])].map((td) => td.textContent)).toEqual([
      "1.00 EUR",
      "2.500001 EUR",
      "0.000001 EUR",
      "2.50 EUR",
      "2",
    ]);
    expect(text()).toContain("Levyrail did not measure or check it");
  });

  it("a cost that is not known is pending, never zero", async () => {
    render(<Report api={fake("a").api} now={DEC_8} />);
    await screen.findByText("2026-12, counted at 28 Dec 2026, 12:00 UTC.");
    const costs = screen
      .getAllByRole("row")
      .filter((r) => r.querySelector("a") !== null)
      .map((r) => r.lastElementChild?.textContent);
    expect(costs).toEqual([
      "pending",
      "none",
      "1.50 EUR, metered (0.000001 EUR self-reported)",
      "1.00 EUR, checked against a provider's bill",
    ]);
  });

  it("x402 payments are shown in atomic units as sent, self-reported, and not added to the cost", async () => {
    render(<Report api={fake("a").api} now={DEC_8} />);
    await screen.findByText("123456789012345678901234567890");
    expect(text()).toContain("Amount, in the token's smallest unit");
    expect(text()).toContain("All self-reported");
    expect(text()).toContain("These payments are not part of the cost above.");
  });

  it("each action links to its page; a missing outcome is 'not ended'", async () => {
    render(<Report api={fake("a").api} now={DEC_8} />);
    const links = await screen.findAllByRole("link", { name: "http.request" });
    expect(links[0]?.getAttribute("href")).toBe("/actions/00000000-0000-4000-8000-000000000001");
    expect(text()).toContain("not ended");
  });

  it.each([
    [new ApiProblem({ status: 400, code: "validation_failed" }), "This month cannot be shown."],
    [new TypeError("network"), "Could not load the report."],
  ])("a failed read says so (%s)", async (err, message) => {
    render(<Report api={{ getReport: () => Promise.reject(err) }} now={DEC_8} />);
    expect((await screen.findByRole("alert")).textContent).toContain(message);
  });

  it("over 500 actions, says that only the newest are shown", async () => {
    const { api } = fake("a");
    render(
      <Report
        now={DEC_8}
        api={{ getReport: (m) => api.getReport(m).then((r) => ({ ...r, more: true })) }}
      />,
    );
    await screen.findByText("Showing the newest actions only: more exist this month.");
  });

  it("is reached from the navigation, over the real client", async () => {
    window.history.replaceState(null, "", "/settings/api-keys");
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
    const seen: string[] = [];
    const client = createApiClient(
      (url) => {
        const path = typeof url === "string" ? url : "";
        seen.push(path);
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
        return Promise.reject(new TypeError("not in this test"));
      },
      () => "",
    );
    render(<App client={client} humanCheck={() => Promise.reject(new Error("unused"))} />);
    fireEvent.click(await screen.findByRole("link", { name: "Reports" }));
    await screen.findByRole("heading", { level: 1, name: "Monthly report" });
    await screen.findByText("Budget this month");
    expect(window.location.pathname).toBe("/reports");
    expect(seen.some((p) => /^\/v1\/report\?month=[0-9]{4}-[0-9]{2}$/.test(p))).toBe(true);
  });

  describe("the month list is in UTC, whatever the browser's time zone", () => {
    const tz = process.env.TZ;
    beforeAll(() => {
      process.env.TZ = "Pacific/Kiritimati"; // UTC+14: already 1 February there
    });
    afterAll(() => {
      process.env.TZ = tz;
    });
    it("the last 12 months, newest first, from the UTC month", async () => {
      const late = new Date("2027-01-31T23:30:00Z");
      expect(late.getMonth()).toBe(1); // the local month is February
      expect(lastMonths(late)).toEqual([
        "2027-01",
        "2026-12",
        "2026-11",
        "2026-10",
        "2026-09",
        "2026-08",
        "2026-07",
        "2026-06",
        "2026-05",
        "2026-04",
        "2026-03",
        "2026-02",
      ]);
      const { api, asked } = fake("a");
      render(<Report api={api} now={() => late} />);
      await screen.findByText("2027-01, counted at 28 Jan 2027, 12:00 UTC.");
      expect(asked).toEqual(["2027-01"]);
    });
  });

  it("another month is read as soon as it is chosen; a past month has no budget", async () => {
    const { api, asked } = fake("a");
    render(<Report api={api} now={DEC_8} />);
    await screen.findByText("Budget this month");
    choose("2026-11");
    await screen.findByText("2026-11, counted at 28 Nov 2026, 12:00 UTC.");
    expect(asked).toEqual(["2026-12", "2026-11"]);
    expect(screen.queryByText("Budget this month")).toBeNull();
  });

  it("while another month loads, the figures of the last one are gone", async () => {
    const { api } = fake("a");
    render(
      <Report
        now={DEC_8}
        api={{
          getReport: (m) => (m === "2026-11" ? new Promise(() => undefined) : api.getReport(m)),
        }}
      />,
    );
    await screen.findByText("Budget this month");
    choose("2026-11");
    expect(screen.getByRole("status").textContent).toBe("Loading the report…");
    expect(text()).not.toContain("2026-12, counted");
    expect(text()).not.toContain("agent-a");
  });

  it.each([
    [
      "an answer",
      (resolve: (r: MonthlyReport) => void) => {
        resolve(report("2026-12", "a"));
      },
    ],
    [
      "a failure",
      (_: unknown, reject: (e: unknown) => void) => {
        reject(new TypeError("late"));
      },
    ],
  ])("%s for a month chosen earlier is not shown", async (_name, settle) => {
    let late: () => void = () => undefined;
    const { api } = fake("a");
    render(
      <Report
        now={DEC_8}
        api={{
          getReport: (m) =>
            m === "2026-12"
              ? new Promise((resolve, reject) => {
                  late = () => {
                    settle(resolve, reject);
                  };
                })
              : api.getReport(m),
        }}
      />,
    );
    choose("2026-10");
    await screen.findByText("2026-10, counted at 28 Oct 2026, 12:00 UTC.");
    late();
    await tick();
    await tick();
    expect(text()).toContain("2026-10, counted at 28 Oct 2026, 12:00 UTC.");
    expect(text()).not.toContain("2026-12, counted");
    expect(text()).not.toContain("Could not load");
  });

  it("Try again reads the month again", async () => {
    let fail = true;
    const { api, asked } = fake("a");
    render(
      <Report
        now={DEC_8}
        api={{
          getReport: (m) => {
            if (fail) {
              fail = false;
              return Promise.reject(new TypeError("network"));
            }
            return api.getReport(m);
          },
        }}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await screen.findByText("2026-12, counted at 28 Dec 2026, 12:00 UTC.");
    expect(asked).toEqual(["2026-12"]);
  });

  it("all the actions of the month shown: no line about more", async () => {
    render(<Report api={fake("a").api} now={DEC_8} />);
    await screen.findByText("Budget this month");
    expect(text()).not.toContain("more exist");
  });

  it("a settled outcome says it is self-reported; a self-reported success never reads verified", async () => {
    const { api } = fake("a");
    render(
      <Report
        now={DEC_8}
        api={{
          getReport: (m) =>
            api.getReport(m).then((r) => ({
              ...r,
              rows: [
                row(
                  8,
                  "agent-a",
                  { state: "pending", amount: null },
                  {
                    outcome: "SUCCEEDED",
                    settled_by_customer: true,
                  },
                ),
              ],
            })),
        }}
      />,
    );
    const link = await screen.findByRole("link", { name: "http.request" });
    const cells = [...(link.closest("tr")?.querySelectorAll("td") ?? [])].map(
      (td) => td.textContent,
    );
    expect(cells[6]).toBe("SUCCEEDED (settled by the customer, self-reported)");
    expect(cells[7]).toBe("self-reported");
    expect(link.closest("tr")?.textContent).not.toContain("verified");
  });

  it("names the cost columns so the checked and the metered figures are not read as nested", async () => {
    render(<Report api={fake("a").api} now={DEC_8} />);
    await screen.findByText("Budget this month");
    const heads = screen
      .getAllByRole("columnheader")
      .slice(0, 6)
      .map((h) => h.textContent);
    expect(heads).toEqual([
      "Currency",
      "Checked against a provider's bill",
      "Metered, not yet checked",
      "of the metered: self-reported",
      "of the metered: not self-reported",
      "Actions with cost still pending",
    ]);
    expect(text()).toContain("The checked and the metered figures cover different actions");
    expect(text()).toContain("observed means Levyrail saw it through a read-only check");
  });

  it("a blocked budget says so, as the Budget screen does", async () => {
    const { api } = fake("a");
    render(
      <Report
        now={DEC_8}
        api={{
          getReport: (m) =>
            api
              .getReport(m)
              .then((r) =>
                r.budget === null
                  ? r
                  : { ...r, budget: { ...r.budget, blocked: true, blocked_reason: "overdrawn" } },
              ),
        }}
      />,
    );
    expect((await screen.findByRole("alert")).textContent).toBe(
      "New proposals are refused for this budget: overdrawn.",
    );
  });
});
