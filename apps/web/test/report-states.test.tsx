import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ReportBranding } from "../src/branding.js";
import { ClientReport } from "../src/ClientReport.js";
import { Report } from "../src/Report.js";
import type { MonthlyReport, ReportRow } from "../src/report.js";

/**
 * ADR-027 §7 (A2; audit findings F8-1, F8-2): an approval that lost its validity, an approval
 * that ran out of time, and a success whose own independent read did not match each read as
 * what they are, on the agency's page and on the client's, with the same counts on both. Two
 * orgs: each page shows its own figures only.
 */
afterEach(cleanup);

const DEC_8 = () => new Date("2026-12-08T10:00:00Z");

const row = (n: number, more: Partial<ReportRow>): ReportRow => ({
  action_id: `00000000-0000-4000-8000-00000000000${String(n)}`,
  created_at: "2026-12-03T10:00:00Z",
  type: `type.n${String(n)}`,
  target: "site.example",
  agent_name: "agent",
  policy_decision: "REQUIRE_APPROVAL",
  approval: "approved",
  outcome: "SUCCEEDED",
  evidence_level: "observed",
  verification: "NOT_CHECKED",
  settled_by_customer: false,
  cost: { state: "not_applicable", amount: null },
  ...more,
});

function report(org: "a" | "b"): MonthlyReport {
  const a = org === "a";
  return {
    month: "2026-12",
    generated_at: "2026-12-08T09:00:00Z",
    totals: {
      proposed: a ? 6 : 2,
      approved_by_person: a ? 3 : 1,
      refused_by_person: 0,
      refused_by_policy: 0,
      succeeded: a ? 4 : 1,
      failed: 0,
      unknown: 0,
      in_progress: 0,
      succeeded_by_evidence: a
        ? { verified: 1, observed: 3, self_reported: 0 }
        : { verified: 0, observed: 1, self_reported: 0 },
      invalidated: a ? 1 : 0,
      expired: a ? 1 : 0,
      verification_failed: a ? 2 : 1,
    },
    cost: [],
    x402_payments: [],
    budget: null,
    rows: a
      ? [
          row(1, { verification: "VERIFIED", evidence_level: "verified" }),
          row(2, { verification: "FAILED" }),
          row(3, { verification: "FAILED" }),
          row(4, { verification: "UNKNOWN" }),
          row(5, { approval: "invalidated", outcome: null, evidence_level: null }),
          row(6, { approval: "expired", outcome: null, evidence_level: null }),
        ]
      : [row(7, { verification: "FAILED" }), row(8, { approval: "refused", outcome: null })],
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

const clientApi = (org: "a" | "b") => ({
  getReport: () => Promise.resolve(report(org)),
  getReportBranding: () => Promise.resolve(brand(org)),
  setReportBranding: () => Promise.reject(new Error("not on this page")),
});

const trOf = async (type: string): Promise<HTMLElement> => {
  const tr = (await screen.findByText(type)).closest("tr");
  if (tr === null) throw new Error(`no row ${type}`);
  return tr;
};

/** The agency's counts, as label → value. */
const counts = (): Record<string, string> =>
  Object.fromEntries(
    [...document.querySelectorAll(".report-counts > div")].map((d) => [
      d.querySelector("dt")?.textContent ?? "",
      d.querySelector("dd")?.textContent ?? "",
    ]),
  );

describe("the agency's report (/reports)", () => {
  it("names an invalidated and an expired approval, never 'approved' or 'not needed'", async () => {
    render(<Report api={{ getReport: () => Promise.resolve(report("a")) }} now={DEC_8} />);
    const inv = await trOf("type.n5");
    expect(inv.textContent).toContain("invalidated: changed, so it did not run");
    expect(inv.textContent).not.toMatch(/approved|not needed/);
    const exp = await trOf("type.n6");
    expect(exp.textContent).toContain("expired: not run in time");
    expect(exp.textContent).not.toMatch(/approved|not needed/);
  });

  it("shows the read-back beside the outcome; a read that did not match is in the danger tone", async () => {
    render(<Report api={{ getReport: () => Promise.resolve(report("a")) }} now={DEC_8} />);
    const header = await screen.findByRole("columnheader", { name: "Read-back" });
    expect(header).toBeTruthy();
    const readBack = async (type: string) => {
      const cells = within(await trOf(type)).getAllByRole("cell");
      return cells[8];
    };
    expect((await readBack("type.n1"))?.textContent).toBe("matched");
    const failed = await readBack("type.n2");
    expect(failed?.querySelector(".lr-badge--danger")?.textContent).toBe("did not match");
    expect((await readBack("type.n4"))?.textContent).toBe("unclear: a person reviews it");
    expect((await readBack("type.n5"))?.textContent).toBe("not checked");
    // The outcome stays what the run reported: the two are never merged into one word.
    expect(within(await trOf("type.n2")).getAllByRole("cell")[6]?.textContent).toBe("Succeeded");
  });

  it("counts the three new states apart, from the server's totals only", async () => {
    render(<Report api={{ getReport: () => Promise.resolve(report("a")) }} now={DEC_8} />);
    await trOf("type.n1");
    expect(counts()).toMatchObject({
      "Approved by a person": "3",
      "Did not run, because it changed": "1",
      "Did not run in time": "1",
      "Levyrail's check did not find what was declared": "2",
    });
    expect(document.body.textContent).toContain(
      "Read-back: what Levyrail found when it read the target itself. Outcome is what the run reported; when the two differ, both are shown.",
    );
  });

  it("org B's page shows B's figures, not A's", async () => {
    render(<Report api={{ getReport: () => Promise.resolve(report("b")) }} now={DEC_8} />);
    await trOf("type.n7");
    expect(counts()).toMatchObject({
      "Did not run, because it changed": "0",
      "Did not run in time": "0",
      "Levyrail's check did not find what was declared": "1",
    });
    expect(screen.queryByText("type.n2")).toBeNull();
  });

  it("an older answer without the new fields shows no new count and no invented read-back", async () => {
    const old = report("a");
    delete old.totals.invalidated;
    delete old.totals.expired;
    delete old.totals.verification_failed;
    for (const r of old.rows) delete r.verification;
    render(<Report api={{ getReport: () => Promise.resolve(old) }} now={DEC_8} />);
    await trOf("type.n1");
    expect(Object.keys(counts())).not.toContain("Did not run, because it changed");
    expect(Object.keys(counts())).not.toContain("Levyrail's check did not find what was declared");
    const cell = within(await trOf("type.n2")).getAllByRole("cell")[8];
    expect(cell?.textContent).toBe("not given");
    expect(cell?.textContent).not.toMatch(/match/);
  });
});

describe("the client's report (/report/client)", () => {
  const tile = (label: string) =>
    within(screen.getByTestId("client-summary")).queryByText(label)?.closest(".client-tile")
      ?.textContent;

  it("says the approval lost its validity or ran out of time, in the client's words", async () => {
    render(<ClientReport api={clientApi("a")} now={DEC_8} />);
    expect((await trOf("type.n5")).textContent).toContain(
      "Approval no longer valid: the action changed, so it did not run",
    );
    expect((await trOf("type.n6")).textContent).toContain("Ran out of time: it did not run");
    expect((await trOf("type.n5")).textContent).not.toContain("Approved by a person");
  });

  it("puts the failed read beside a success, without naming Levyrail", async () => {
    render(<ClientReport api={clientApi("a")} now={DEC_8} />);
    const tr = await trOf("type.n2");
    expect(tr.textContent).toContain("Succeeded");
    expect(tr.textContent).toContain("but the check did not find what was declared");
    expect((await trOf("type.n1")).textContent).not.toContain("did not find what was declared");
    expect((await trOf("type.n4")).textContent).not.toContain("did not find what was declared");
  });

  it("shows the 'Read did not match' tile with the agency page's number, and B its own", async () => {
    const { unmount } = render(<ClientReport api={clientApi("a")} now={DEC_8} />);
    await trOf("type.n1");
    expect(tile("Read did not match")).toContain("2");
    unmount();
    render(<ClientReport api={clientApi("b")} now={DEC_8} />);
    await trOf("type.n7");
    expect(tile("Read did not match")).toContain("1");
    expect(tile("Read did not match")).not.toContain("2");
  });

  it("never shows the tile at zero, nor when the server does not give the count", async () => {
    const zero = report("a");
    zero.totals.verification_failed = 0;
    const { unmount } = render(
      <ClientReport
        api={{ ...clientApi("a"), getReport: () => Promise.resolve(zero) }}
        now={DEC_8}
      />,
    );
    await trOf("type.n1");
    expect(tile("Read did not match")).toBeUndefined();
    unmount();
    const absent = report("a");
    delete absent.totals.verification_failed;
    render(
      <ClientReport
        api={{ ...clientApi("a"), getReport: () => Promise.resolve(absent) }}
        now={DEC_8}
      />,
    );
    await trOf("type.n1");
    expect(tile("Read did not match")).toBeUndefined();
  });
});
