/**
 * The owner's service totals (ops #5 8137919352, 8137951338): the answer of `GET /v1/owner/totals`
 * as the page reads it (shape proposed in 8138289420), and the figures for a range of 7, 30 or 90
 * days. Counts only, whole numbers, nothing that names a tenant. The function behind the route
 * always serves 90 days; the page picks the range (C14 8137985904), so nothing goes back.
 */

export interface OwnerDay {
  day: string;
  /** All accounts at the end of the day. */
  accounts: number;
  new_accounts: number;
  checks_verified: number;
  checks_mismatch: number;
  checks_other: number;
  receipts_signed: number;
  receipts_public: number;
  receipts_anchored: number;
  /** Jobs waiting at the end of the day. */
  jobs_waiting: number;
  errors: number;
}

export interface OwnerTotals {
  generated_at: string;
  /** Oldest first. */
  days: OwnerDay[];
  now: {
    accounts: number;
    new_today: number;
    active_7d: number;
    active_prev_7d: number;
    anchor_waiting: number;
    jobs_waiting: number;
    jobs_stuck: number;
    errors_24h: number;
  };
  funnel: {
    accounts: number;
    first_check: number;
    first_signed_receipt: number;
    made_public: number;
  };
  sources: { source: string; checks_7d: number; checks_30d: number; checks_90d: number }[];
  apart: { test_orgs: number; sandbox_accounts: number; checks: number };
}

export type Range = 7 | 30 | 90;
export const RANGES: readonly Range[] = [7, 30, 90];

const DAY_KEYS = [
  "accounts",
  "new_accounts",
  "checks_verified",
  "checks_mismatch",
  "checks_other",
  "receipts_signed",
  "receipts_public",
  "receipts_anchored",
  "jobs_waiting",
  "errors",
] as const;

const count = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const counts = (v: unknown, keys: readonly string[]): boolean =>
  isObject(v) && keys.every((k) => count(v[k]));

/** The answer, if it has exactly the shape the page draws; null otherwise, never a guess. */
export function readTotals(body: unknown): OwnerTotals | null {
  if (!isObject(body) || typeof body.generated_at !== "string") return null;
  if (Number.isNaN(Date.parse(body.generated_at))) return null;
  const { days, now, funnel, sources, apart } = body;
  if (!Array.isArray(days) || days.length === 0) return null;
  const dayOk = (d: unknown) =>
    counts(d, DAY_KEYS) && /^\d{4}-\d{2}-\d{2}$/.test(String((d as { day?: unknown }).day));
  if (!days.every(dayOk)) return null;
  // The figures count back from the last day, so the days must run oldest first, one day apart,
  // with none missing (C7 on #2719): a gap would make "+7 in 7 days" read +8 with nothing to show.
  const at = (d: unknown) => Date.parse(`${(d as { day: string }).day}T00:00:00Z`);
  // A date that is not on the calendar ("2026-02-29") rolls over in Date.parse: read it back.
  const real = (d: unknown) =>
    !Number.isNaN(at(d)) &&
    new Date(at(d)).toISOString().slice(0, 10) === (d as { day: string }).day;
  if (!days.every(real)) return null;
  for (let i = 1; i < days.length; i++)
    if (at(days[i]) - at(days[i - 1]) !== 86_400_000) return null;
  const nowKeys = ["accounts", "new_today", "active_7d", "active_prev_7d", "anchor_waiting"];
  if (!counts(now, [...nowKeys, "jobs_waiting", "jobs_stuck", "errors_24h"])) return null;
  if (!counts(funnel, ["accounts", "first_check", "first_signed_receipt", "made_public"]))
    return null;
  if (!counts(apart, ["test_orgs", "sandbox_accounts", "checks"])) return null;
  const sourceOk = (s: unknown) =>
    counts(s, ["checks_7d", "checks_30d", "checks_90d"]) &&
    typeof (s as { source?: unknown }).source === "string";
  if (!Array.isArray(sources) || !sources.every(sourceOk)) return null;
  return body as unknown as OwnerTotals;
}

/** "1,348": whole numbers, grouped. */
export const whole = (n: number): string => n.toLocaleString("en-GB");

/** A share is shown only from a base of 20 (8137951338): fewer would tell on a few people. */
export const SHARE_BASE = 20;
export function shareOf(part: number, base: number): string | null {
  if (base < SHARE_BASE) return null;
  return `${String(Math.round((part * 100) / base))}%`;
}

/** "+9 in 7 days", "−2 in 7 days", "No change in 7 days". */
export function change(n: number, tail = "in 7 days"): string {
  if (n === 0) return `No change ${tail}`;
  return `${n > 0 ? "+" : "−"}${whole(Math.abs(n))} ${tail}`;
}

const SOURCE_WORDS: Readonly<Record<string, string>> = {
  notion: "Notion",
  wordpress: "WordPress",
  shopify: "Shopify",
  public_page: "A public page",
};
export const sourceWord = (s: string): string => SOURCE_WORDS[s] ?? s;

const sum = (days: readonly OwnerDay[], k: (typeof DAY_KEYS)[number]) =>
  days.reduce((t, d) => t + d[k], 0);
const checksOf = (d: OwnerDay) => d.checks_verified + d.checks_mismatch + d.checks_other;

/** What the page draws for one range. */
export function figures(t: OwnerTotals, range: Range) {
  const days = t.days.slice(-range);
  const week = t.days.slice(-7);
  const first = days[0];
  const last = days[days.length - 1];
  const weekAgo = t.days[t.days.length - 8];
  const key = range === 7 ? "checks_7d" : range === 30 ? "checks_30d" : "checks_90d";
  const sources = t.sources
    .map((s) => ({ source: s.source, checks: s[key] }))
    .filter((s) => s.checks > 0)
    .sort((a, b) => b.checks - a.checks);
  return {
    days,
    accountsWeek: weekAgo === undefined ? null : t.now.accounts - weekAgo.accounts,
    accountsRange: first === undefined || last === undefined ? 0 : last.accounts - first.accounts,
    checks: days.reduce((n, d) => n + checksOf(d), 0),
    checksWeek: week.reduce((n, d) => n + checksOf(d), 0),
    verified: sum(days, "checks_verified"),
    mismatch: sum(days, "checks_mismatch"),
    other: sum(days, "checks_other"),
    signed: sum(days, "receipts_signed"),
    signedWeek: sum(week, "receipts_signed"),
    public: sum(days, "receipts_public"),
    publicWeek: sum(week, "receipts_public"),
    anchored: sum(days, "receipts_anchored"),
    anchoredWeek: sum(week, "receipts_anchored"),
    errors: sum(days, "errors"),
    sources,
    sourcesTotal: sources.reduce((n, s) => n + s.checks, 0),
  };
}
