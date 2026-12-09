import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { FAKE_NOTICE, FAKE_ORGS, createFakeClient } from "../src/dev/fake-client.js";
import type { MonthlyReport } from "../src/report.js";
import { Root } from "../src/Root.js";

afterEach(cleanup);

const [A, B] = FAKE_ORGS;
const month = (orgId: (typeof FAKE_ORGS)[number], m = "2026-11") =>
  createFakeClient(orgId).request<MonthlyReport>("GET", `/v1/report?month=${m}`);

describe("the dev fake answers the monthly report per workspace", () => {
  it("each workspace reads its own month: no action, agent or currency of the other", async () => {
    const [a, b] = await Promise.all([month(A), month(B)]);
    expect(b.month).toBe("2026-11");
    expect(b.cost.map((c) => c.currency)).toEqual(["USD"]);
    expect(a.cost.map((c) => c.currency)).toEqual(["EUR"]);
    expect(new Set(b.rows.map((r) => r.agent_name))).toEqual(new Set(["newsletter-agent"]));
    expect(a.rows.some((r) => r.agent_name === "newsletter-agent")).toBe(false);
    const ids = new Set(a.rows.map((r) => r.action_id));
    expect(b.rows.filter((r) => ids.has(r.action_id))).toEqual([]);
  });

  it("workspace B's totals match its rows, newest first, money as strings", async () => {
    const b = await month(B);
    expect(b.totals.proposed).toBe(b.rows.length);
    expect(b.totals.succeeded).toBe(b.rows.filter((r) => r.outcome === "SUCCEEDED").length);
    expect(b.totals.in_progress).toBe(b.rows.filter((r) => r.outcome === null).length);
    expect(b.cost[0]?.pending_actions).toBe(
      b.rows.filter((r) => r.cost.state === "pending").length,
    );
    const times = b.rows.map((r) => r.created_at);
    expect(times).toEqual([...times].sort().reverse());
    for (const r of b.rows)
      if (r.cost.amount) expect(typeof r.cost.amount.amount_micros).toBe("string");
  });

  it.each([A, B])(
    "workspace %s: the cost line sums its rows by state, as the API does",
    async (orgId) => {
      const r = await month(orgId);
      const sum = (state: string) =>
        r.rows
          .filter((x) => x.cost.state === state)
          .reduce((t, x) => t + BigInt(x.cost.amount?.amount_micros ?? "0"), 0n)
          .toString();
      expect(r.cost[0]?.metered_micros).toBe(sum("metered"));
      expect(r.cost[0]?.reconciled_micros).toBe(sum("reconciled"));
      // measured = metered − self-reported, as the API derives it.
      const c = r.cost[0];
      expect(BigInt(c?.measured_micros ?? "x")).toBe(
        BigInt(c?.metered_micros ?? "0") - BigInt(c?.self_reported_micros ?? "0"),
      );
    },
  );

  // A regression guard: workspace B's month has its own validation, which must stay.
  it("workspace B refuses a month that is not YYYY-MM, as the API does", async () => {
    await expect(month(B, "2026-13")).rejects.toMatchObject({
      problem: { status: 400, code: "validation_failed" },
    });
  });

  it("after sign-out the report is 401, not the last workspace's month", async () => {
    for (const orgId of FAKE_ORGS) {
      const client = createFakeClient(orgId);
      await client.request("DELETE", "/v1/session");
      await expect(client.request("GET", "/v1/report?month=2026-11")).rejects.toMatchObject({
        problem: { status: 401, code: "unauthorized" },
      });
    }
  });

  it("the Report screen of workspace B shows its own agent and none of A's", async () => {
    window.history.replaceState(null, "", "/report");
    render(
      <Root
        client={createFakeClient(B)}
        notice={FAKE_NOTICE}
        humanCheck={() => Promise.reject(new Error("unused"))}
      />,
    );
    expect((await screen.findAllByText(/newsletter-agent/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/content-agent|crm-agent/)).toBeNull();
  });
});
