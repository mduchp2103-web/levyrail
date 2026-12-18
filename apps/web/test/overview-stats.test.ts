import { describe, expect, it } from "vitest";
import {
  formatBp,
  formatSpend,
  formatWaiting,
  lastSevenDays,
  summarizeWeek,
} from "../src/overview-stats.js";
import type { AgentRate, VerifiedRates } from "../src/verified-rate.js";

const agent = (id: string, verified: number, failed: number): AgentRate => ({
  agent_id: id,
  agent_name: id,
  proposed: verified + failed,
  sandbox: 0,
  finished: verified + failed,
  verified_rate_bp: null,
  denied_by_policy: 0,
  rejected: 0,
  invalidated: 0,
  lapsed: 0,
  pending: 0,
  execution_failed: failed,
  unknown: 0,
  verification_failed: 0,
  verified,
  not_checked: 0,
});
const day = (...agents: AgentRate[]): VerifiedRates => ({
  window: { since: "2026-12-12T00:00:00Z", until: "2026-12-13T00:00:00Z" },
  agents,
});

describe("Overview KPI row", () => {
  it("asks today's window in whole seconds, so the echoed window matches (C9 S1)", () => {
    const w = lastSevenDays(new Date("2026-12-18T03:20:05.678Z"));
    expect(w[6]?.until.toISOString()).toBe("2026-12-18T03:20:05.000Z");
  });

  it("cuts seven UTC days, today's ending now", () => {
    const now = new Date("2026-12-18T03:20:00Z");
    const w = lastSevenDays(now);
    expect(w).toHaveLength(7);
    expect(w[0]?.since.toISOString()).toBe("2026-12-12T00:00:00.000Z");
    expect(w[5]?.until.toISOString()).toBe("2026-12-18T00:00:00.000Z");
    expect(w[6]?.until.getTime()).toBe(now.getTime());
  });

  it("sums every agent's answers per day and over the week", () => {
    const s = summarizeWeek([
      day(agent("a", 3, 1), agent("b", 2, 0)),
      day(),
      day(agent("a", 1, 1)),
    ]);
    expect(s.finished).toBe(8);
    expect(s.daily).toEqual([6n, 0n, 2n]);
    expect(s.verifiedBp).toBe(7500);
    expect(s.dailyBp).toEqual([8333n, null, 5000n]);
    expect(formatBp(s.verifiedBp ?? 0)).toBe("75.0 %");
  });

  it("gives no rate below the minimum of finished actions, never 0 %", () => {
    expect(summarizeWeek([day(agent("a", 0, 4))]).verifiedBp).toBeNull();
    expect(formatBp(9999)).toBe("99.9 %");
  });

  it("says 50+ when the queue has more pages", () => {
    expect(formatWaiting(50, true)).toBe("50+");
    expect(formatWaiting(3, false)).toBe("3");
  });

  it("formats spend against the budget, and nothing for an unreadable amount", () => {
    const b = {
      budget_id: "b",
      currency: "USD",
      period: { start: "", end: "" },
      limit_micros: "50000000",
      spent_micros: "12500000",
      held_micros: "0",
      available_micros: "37500000",
      blocked: false,
      blocked_reason: null,
    };
    expect(formatSpend(b)).toEqual({ value: "12.50 USD", hint: "of 50.00 USD budget" });
    expect(formatSpend({ ...b, spent_micros: "x" })).toBeNull();
  });
});
