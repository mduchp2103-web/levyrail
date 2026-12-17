// The weekly report e-mail (ADR-027 §2.2): a pure function from numbers the database already counted
// to a subject and a plain-text body. No network, no database, no clock. It holds only counts and
// money, one link and the org's name; it holds no row, no payload text, no agent name, no host or
// URL of a target, no person's name or address, and no settle note (the input has no place for them).
//
// Rule 1: money arrives as the API's integer strings of micro-units and is written by the shared
// `formatMicros` (exact, `packages/money`); no amount is ever a JS number. Rule 7: an unknown cost
// is a count with the word "pending", never an amount of 0. Plain text only: no image, no remote
// content and no tracking link or pixel; the one link is built from the configured dashboard
// origin, never from data. No word says "audited" or "compliant"; "verified", "observed" and
// "self-reported" are the receipt's own evidence words (rule 10).
import { formatMicros } from "./format.js";

export interface WeeklyReportTotals {
  readonly proposed: number;
  readonly approvedByPerson: number;
  readonly refusedByPerson: number;
  readonly refusedByPolicy: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly unknown: number;
  readonly inProgress: number;
  readonly succeededByEvidence: {
    readonly verified: number;
    readonly observed: number;
    readonly selfReported: number;
  };
}

/** One currency of the week's cost, as the counting function gives it (amounts as integer strings). */
export interface WeeklyReportCost {
  readonly currency: string;
  readonly meteredMicros: string;
  /** The self-reported part of `meteredMicros`. */
  readonly selfReportedMicros: string;
  readonly reconciledMicros: string;
  /** Actions whose cost is not known yet: a count, never an amount. */
  readonly pendingActions: number;
}

export interface WeeklyReportInput {
  /** The org's name; the one piece of tenant text in the message, in the body only. */
  readonly orgName: string;
  /** The Monday (UTC) the week starts on, `YYYY-MM-DD`. */
  readonly weekStart: string;
  readonly totals: WeeklyReportTotals;
  readonly cost: readonly WeeklyReportCost[];
  /** How many x402 payments the agents reported; their amounts are in the asset's own units and not here. */
  readonly x402Payments: number;
  /** The configured dashboard origin: `https://host` (or `http://localhost[:port]` in development). */
  readonly dashboardOrigin: string;
}

export interface WeeklyReportEmail {
  readonly subject: string;
  readonly text: string;
}

/** The name of the org in the body: at most 80 code points, no control, bidirectional or tag character. */
const NAME_MAX = 80;
const NAME_HIDDEN =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001F\u007F-\u009F\u061C\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF\u{E0000}-\u{E007F}]/gu;

export function cleanOrgName(name: string): string {
  const one = name.replace(NAME_HIDDEN, " ").replace(/\s+/g, " ").trim();
  const cut = Array.from(one).slice(0, NAME_MAX).join("").trim();
  return cut === "" ? "(no name)" : cut;
}

const DATE = /^([0-9]{4})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;
const ORIGIN =
  /^(https:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:[0-9]{1,5})?|http:\/\/localhost(:[0-9]{1,5})?)$/;
const COUNT = /^(0|[1-9][0-9]{0,8})$/;

/** The week named by its Monday: `[start, end]` as `YYYY-MM-DD`, both UTC, end = start + 6 days. */
function weekDates(weekStart: string): [string, string] {
  if (!DATE.test(weekStart)) throw new RangeError("weekStart is YYYY-MM-DD");
  const start = new Date(`${weekStart}T00:00:00.000Z`);
  if (Number.isNaN(start.getTime()) || start.toISOString().slice(0, 10) !== weekStart)
    throw new RangeError("weekStart is a date that exists");
  if (start.getUTCDay() !== 1) throw new RangeError("weekStart is a Monday");
  const end = new Date(start.getTime() + 6 * 86_400_000);
  return [weekStart, end.toISOString().slice(0, 10)];
}

const count = (n: number, what: string): string => {
  if (!Number.isInteger(n) || !COUNT.test(String(n))) throw new RangeError(`${what} is a count`);
  return String(n);
};

const money = (micros: string, currency: string): string => {
  const out = formatMicros(micros, currency);
  if (out === null)
    throw new RangeError("a cost is an integer string of micro-units and a currency");
  return out;
};

export function buildWeeklyReportEmail(input: WeeklyReportInput): WeeklyReportEmail {
  const [from, to] = weekDates(input.weekStart);
  if (!ORIGIN.test(input.dashboardOrigin))
    throw new RangeError("dashboardOrigin is an https origin, or http://localhost in development");
  const t = input.totals;
  const period = `${from} to ${to} (UTC)`;
  // The subject never holds the org's name or anything else of the tenant (AC-W10).
  const subject = `Levyrail weekly report, ${period}`;

  const lines: string[] = [
    "Levyrail weekly report",
    "",
    `Workspace: ${cleanOrgName(input.orgName)}`,
    `Period: ${period}`,
    "",
  ];

  if (t.proposed === 0) {
    // A week with no action still gets the e-mail: a missing e-mail must never read as a quiet week.
    lines.push("No actions this week.");
  } else {
    lines.push(
      "Actions",
      `  Proposed: ${count(t.proposed, "proposed")}`,
      `  Approved by a person: ${count(t.approvedByPerson, "approved")}`,
      `  Refused by a person: ${count(t.refusedByPerson, "refused by a person")}`,
      `  Refused by policy: ${count(t.refusedByPolicy, "refused by policy")}`,
      `  Ended SUCCEEDED: ${count(t.succeeded, "succeeded")} (verified ${count(t.succeededByEvidence.verified, "verified")}, observed ${count(t.succeededByEvidence.observed, "observed")}, self-reported ${count(t.succeededByEvidence.selfReported, "self-reported")})`,
      `  Ended FAILED: ${count(t.failed, "failed")}`,
      `  Ended UNKNOWN: ${count(t.unknown, "unknown")}`,
      `  Still in progress: ${count(t.inProgress, "in progress")}`,
    );
    lines.push("", "Cost");
    if (input.cost.length === 0) lines.push("  No cost recorded.");
    for (const c of input.cost) {
      lines.push(
        `  ${c.currency}`,
        `    Metered: ${money(c.meteredMicros, c.currency)}`,
        `    Of which self-reported: ${money(c.selfReportedMicros, c.currency)}`,
        // "0" here means no provider bill has been matched yet, which is not a bill of nothing.
        `    Reconciled with the provider's bill: ${c.reconciledMicros === "0" ? "none yet" : money(c.reconciledMicros, c.currency)}`,
        `    Actions with cost pending: ${count(c.pendingActions, "pending")}`,
      );
    }
    if (input.x402Payments > 0)
      lines.push(
        "",
        `x402 payments reported by agents: ${count(input.x402Payments, "x402 payments")}. They are self-reported, in the asset's own units, and are not in the amounts above.`,
      );
  }

  lines.push(
    "",
    `Report: ${input.dashboardOrigin}/report`,
    "(You need to sign in; the link alone shows nothing.)",
    "",
    "You get this e-mail because the weekly report is switched on for this address in Notifications settings in the dashboard. Turn it off there to stop it.",
  );
  return { subject, text: lines.join("\n") };
}
