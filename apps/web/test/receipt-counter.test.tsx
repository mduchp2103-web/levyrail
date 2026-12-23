// The receipt counter (must-have 3, ADR-032 §3.8): today's actions against the daily quota and,
// once `GET /v1/usage` carries them, today's verifications on their own card. Two orgs (rule 16):
// each sees its own counts only, as its own session's read gives them.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Usage } from "../src/planned-account.js";
import { dailyCount, ReceiptCounter } from "../src/ReceiptCounter.js";

afterEach(cleanup);

const NOW = new Date("2026-12-23T10:00:00Z");
const RESETS = "2026-12-24T00:00:00Z";

const usage = (actions: unknown, verifications?: unknown): Usage =>
  ({
    plan: "free",
    day: "2026-12-23",
    actions,
    ...(verifications === undefined ? {} : { verifications }),
  }) as Usage;

const ORGS = [
  {
    name: "org A",
    u: usage(
      { used: 3, limit: 100, remaining: 97, resets_at: RESETS },
      { used: 2, limit: 20, resets_at: RESETS },
    ),
  },
  {
    name: "org B",
    u: usage(
      { used: 41, limit: 1000, remaining: 959, resets_at: RESETS },
      { used: 17, limit: 500, resets_at: RESETS },
    ),
  },
];

function show(getUsage: () => Promise<Usage>) {
  render(<ReceiptCounter api={{ getUsage }} now={() => NOW} />);
}
const card = (label: string) => screen.queryByRole("group", { name: label });
const region = () => screen.getByRole("region", { name: "Receipts today" });

describe("receipt counter", () => {
  for (const org of ORGS) {
    it(`${org.name}: its own actions and verifications today, each with its limit and reset`, async () => {
      show(() => Promise.resolve(org.u));
      const verifications = await screen.findByRole("group", { name: "Verifications today" });
      const actions = card("Actions today");
      const a = org.u.actions;
      const v = (org.u as Usage & { verifications: { used: number; limit: number } }).verifications;
      expect(actions?.textContent).toContain(String(a.used));
      expect(actions?.textContent).toContain(`of ${String(a.limit)} a day; resets in 14 hours`);
      expect(verifications.textContent).toContain(String(v.used));
      expect(verifications.textContent).toContain(
        `of ${String(v.limit)} a day; resets in 14 hours`,
      );
      expect(within(region()).getAllByText(/24 Dec 2026, 00:00 UTC/)).toHaveLength(2);
      const other = ORGS.find((o) => o !== org);
      expect(region().textContent).not.toContain(`of ${String(other?.u.actions.limit)} a day`);
    });
  }

  it("while reading: the actions card is in place and busy, nothing says 0", () => {
    show(() => new Promise<Usage>(() => undefined));
    expect(card("Actions today")?.getAttribute("aria-busy")).toBe("true");
    expect(region().textContent).not.toMatch(/\b0\b/);
    expect(card("Verifications today")).toBeNull();
  });

  it("a failed read shows — with its reason, never 0", async () => {
    show(() => Promise.reject(new TypeError("network")));
    const abbr = await screen.findByTitle("This count could not be read just now.");
    expect(abbr.textContent).toBe("Not available");
    expect(card("Actions today")?.textContent).toContain("—");
    expect(region().textContent).not.toMatch(/\b0\b/);
    expect(card("Verifications today")).toBeNull();
  });

  it("before the route carries verifications, only the actions card shows", async () => {
    show(() => Promise.resolve(usage({ used: 5, limit: 100, remaining: 95, resets_at: RESETS })));
    expect(await screen.findByText(/of 100 a day/)).toBeTruthy();
    expect(card("Verifications today")).toBeNull();
  });

  it("a quota used up says so, with when it resets", async () => {
    show(() =>
      Promise.resolve(
        usage(
          { used: 100, limit: 100, remaining: 0, resets_at: RESETS },
          { used: 20, limit: 20, resets_at: RESETS },
        ),
      ),
    );
    await screen.findByRole("group", { name: "Verifications today" });
    expect(screen.getAllByText(/Daily quota used; it resets/)).toHaveLength(2);
  });

  it("a malformed verifications value shows no card; malformed actions show as unreadable", async () => {
    show(() =>
      Promise.resolve(
        usage(
          { used: -1, limit: 100, resets_at: RESETS },
          { used: 1, limit: "20", resets_at: RESETS },
        ),
      ),
    );
    await screen.findByTitle("This count could not be read just now.");
    expect(card("Verifications today")).toBeNull();
    expect(card("Actions today")?.textContent).toContain("—");
  });

  it.each([
    [null],
    [{}],
    [{ used: 1.5, limit: 2, resets_at: RESETS }],
    [{ used: 1, limit: Number.MAX_SAFE_INTEGER + 1, resets_at: RESETS }],
    [{ used: 1, limit: 2, resets_at: "tomorrow" }],
    [{ used: 1, limit: 2, resets_at: "2026-12-24" }],
    [{ used: 1, limit: 2, resets_at: "2026-13-45T00:00:00Z" }],
  ])("dailyCount refuses %j", (v) => {
    expect(dailyCount(v)).toBeNull();
  });

  it("dailyCount keeps exactly the three fields", () => {
    expect(dailyCount({ used: 0, limit: 20, resets_at: RESETS, extra: 1 })).toEqual({
      used: 0,
      limit: 20,
      resets_at: RESETS,
    });
  });
});

describe("on the Overview", () => {
  it("reads the usage once, under the KPI row, and not at all for an api without it", async () => {
    const { Overview } = await import("../src/Overview.js");
    let reads = 0;
    const base = {
      listActions: () => Promise.resolve({ data: [], next_cursor: null }),
      getBudget: () => new Promise<never>(() => undefined),
      verifiedRates: () => new Promise<never>(() => undefined),
      getOnboarding: () => new Promise<never>(() => undefined),
    };
    const api = {
      ...base,
      getUsage: () => {
        reads += 1;
        return Promise.resolve(ORGS[0]?.u as Usage);
      },
    };
    const view = render(<Overview api={api} now={() => NOW} />);
    await screen.findByRole("group", { name: "Verifications today" });
    view.rerender(<Overview api={api} now={() => NOW} />);
    expect(reads).toBe(1);
    const stats = screen.getByRole("region", { name: "Last 7 days" });
    expect(stats.compareDocumentPosition(region()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    cleanup();

    render(<Overview api={base as never} now={() => NOW} />);
    expect(screen.queryByRole("region", { name: "Receipts today" })).toBeNull();
  });
});
