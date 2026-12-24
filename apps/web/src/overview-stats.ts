/**
 * The Overview's KPI row (redesign spec v1), worked out only from endpoints that exist: the
 * verified rates over seven one-day windows, the first page of PENDING actions and the budget.
 * Nothing here is invented: a figure with no data behind it is `null` ("Pending" or "Not
 * available yet" on the card), never 0 (hard rule 7).
 */
import type { BudgetStatus } from "./budget.js";
import { formatMicrosToCents } from "./money.js";
import { MIN_FINISHED, type RateWindow, type VerifiedRates } from "./verified-rate.js";

const DAY = 86_400_000;

/**
 * The seven UTC days that end with today's, oldest first; today's ends at `now` in whole seconds:
 * the window is echoed back and compared, and §4.18 writes instants in seconds (as #1695). In the
 * first second of a UTC day today's window would be empty (`since == until`), which the API
 * refuses: the seven days are then the seven whole days before it (Codex V6, #1779).
 */
export function lastSevenDays(at: Date): RateWindow[] {
  const now = new Date(Math.floor(at.getTime() / 1000) * 1000);
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const today = midnight === now.getTime() ? midnight - DAY : midnight;
  return Array.from({ length: 7 }, (_, i) => {
    const since = today - (6 - i) * DAY;
    return {
      since: new Date(since),
      until: i === 6 ? now : new Date(since + DAY),
    };
  });
}

export interface WeekSummary {
  /** Finished actions over the seven days. */
  readonly finished: number;
  /** Finished actions per day, oldest first, for the sparkline. */
  readonly daily: readonly bigint[];
  /** Verified share of the finished, in basis points; null below MIN_FINISHED (ADR-016 §2.3). */
  readonly verifiedBp: number | null;
  /**
   * Each day's verified share in basis points, one position per day, oldest first: null for a day
   * without finished actions (a gap, never 0), so the sparkline keeps the days where they are
   * (Codex V6, #1779).
   */
  readonly dailyBp: readonly (bigint | null)[];
}

/** Sums the seven daily answers over every agent. */
export function summarizeWeek(days: readonly VerifiedRates[]): WeekSummary {
  let finished = 0;
  let verified = 0;
  const dailyBp: (bigint | null)[] = [];
  const daily = days.map((d) => {
    const f = d.agents.reduce((n, a) => n + a.finished, 0);
    const v = d.agents.reduce((n, a) => n + a.verified, 0);
    finished += f;
    verified += v;
    dailyBp.push(f > 0 ? BigInt(Math.floor((v * 10_000) / f)) : null);
    return BigInt(f);
  });
  const verifiedBp = finished < MIN_FINISHED ? null : Math.floor((verified * 10_000) / finished);
  return { finished, daily, verifiedBp, dailyBp };
}

/** "87.5 %" from basis points, cut (not rounded up) to one decimal. */
export const formatBp = (bp: number): string =>
  `${String(Math.floor(bp / 100))}.${String(Math.floor((bp % 100) / 10))} %`;

/** The pending count of the first page: "50+" when the API has more. */
export const formatWaiting = (count: number, more: boolean): string =>
  more ? `${String(count)}+` : String(count);

/** "12.50 of 50.00 USD"; null when an amount is unreadable, so the card says "Pending", not 0. */
export function formatSpend(b: BudgetStatus): { value: string; hint: string } | null {
  // Cents on the card (C12): the spend rounded up, the limit down, so neither flatters the budget.
  const spent = formatMicrosToCents(b.spent_micros, "up");
  const limit = formatMicrosToCents(b.limit_micros, "down");
  if (spent === null || limit === null) return null;
  const parts = [`of ${limit} ${b.currency} budget`];
  // Held is cost not yet settled (hard rule 7): said whenever there is some, rounded up, so the
  // card never reads as if nothing were committed (walk 19).
  // An unreadable held amount is unknown, not none: the card says "Pending", never 0.
  if (!/^\d+$/.test(b.held_micros)) return null;
  if (BigInt(b.held_micros) > 0n) {
    const text = formatMicrosToCents(b.held_micros, "up");
    if (text === null) return null;
    parts.push(`${text} ${b.currency} held, not settled yet`);
  }
  // A blocked budget (or one that went below zero) refuses new proposals; the card says so.
  const below = /^-\d+$/.test(b.available_micros);
  if (b.blocked || below) parts.push("Blocked: new proposals are refused");
  return { value: `${spent} ${b.currency}`, hint: parts.join(" · ") };
}
