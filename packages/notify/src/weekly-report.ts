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
  /**
   * ADR-027 §7 (A2): approvals that lost their validity before the action ran, counted apart from the
   * approvals that held, and the successes whose independent read did not match (a part of `succeeded`).
   */
  readonly invalidated: number;
  readonly expired: number;
  readonly verificationFailed: number;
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

/**
 * The name of the org in the body: at most 80 code points, no control, bidirectional, tag or invisible
 * character (the set of ADR-027 §2.8; a zero-width joiner or non-joiner stays, as the report page keeps it).
 * Each such character becomes a space, so two words never join into one; runs of spaces collapse.
 */
const NAME_MAX = 80;
const NAME_HIDDEN =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001F\u007F-\u009F\u061C\u200B\u200E\u200F\u2028-\u202E\u2060\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu;

export function cleanOrgName(name: string): string {
  const one = name
    .replace(/\p{Cs}/gu, "\uFFFD")
    .replace(NAME_HIDDEN, " ")
    .replace(/\s+/g, " ")
    .trim();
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
  if (!Number.isInteger(n) || Object.is(n, -0) || !COUNT.test(String(n)))
    throw new RangeError(`${what} is a count`);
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
  const port = /:([0-9]+)$/.exec(input.dashboardOrigin)?.[1];
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535))
    throw new RangeError("dashboardOrigin has a port from 1 to 65535");
  const t = input.totals;
  // Every input is checked before anything is written, whatever the week holds: a bad figure is never
  // left out silently (an empty week with a cost or an x402 payment is an inconsistent input).
  const n = {
    proposed: count(t.proposed, "proposed"),
    approved: count(t.approvedByPerson, "approved"),
    refusedPerson: count(t.refusedByPerson, "refused by a person"),
    refusedPolicy: count(t.refusedByPolicy, "refused by policy"),
    succeeded: count(t.succeeded, "succeeded"),
    verified: count(t.succeededByEvidence.verified, "verified"),
    observed: count(t.succeededByEvidence.observed, "observed"),
    selfReported: count(t.succeededByEvidence.selfReported, "self-reported"),
    invalidated: count(t.invalidated, "invalidated"),
    expired: count(t.expired, "expired"),
    verificationFailed: count(t.verificationFailed, "read did not match"),
    failed: count(t.failed, "failed"),
    unknown: count(t.unknown, "unknown"),
    inProgress: count(t.inProgress, "in progress"),
    x402: count(input.x402Payments, "x402 payments"),
  };
  const costLines = input.cost.map((c) => ({
    currency: c.currency,
    metered: money(c.meteredMicros, c.currency),
    selfReported: money(c.selfReportedMicros, c.currency),
    reconciled: money(c.reconciledMicros, c.currency),
    pending: count(c.pendingActions, "pending"),
  }));
  // The three new figures are parts of the others (a read that did not match is a success; an
  // approval that did not hold is a proposal): a figure above the whole is an inconsistent input.
  if (Number(n.verificationFailed) > Number(n.succeeded))
    throw new RangeError("the reads that did not match are a part of the successes");
  if (Number(n.invalidated) + Number(n.expired) > Number(n.proposed))
    throw new RangeError("the approvals that did not hold are a part of the proposals");
  if (n.proposed === "0" && (costLines.length > 0 || n.x402 !== "0"))
    throw new RangeError("a week with no action holds no cost and no x402 payment");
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

  if (n.proposed === "0") {
    // A week with no action still gets the e-mail: a missing e-mail must never read as a quiet week.
    lines.push("No actions this week.");
  } else {
    lines.push(
      "Actions",
      `  Proposed: ${n.proposed}`,
      `  Approved by a person: ${n.approved}`,
      `  Refused by a person: ${n.refusedPerson}`,
      `  Refused by policy: ${n.refusedPolicy}`,
      `  Ended SUCCEEDED: ${n.succeeded} (verified ${n.verified}, observed ${n.observed}, self-reported ${n.selfReported})`,
      // Shown only when above zero (ADR-027 §7.2 item 5): a part of the line above, never beside it.
      ...(n.verificationFailed === "0"
        ? []
        : [
            `    Of these, Levyrail's check did not find what was declared: ${n.verificationFailed}`,
          ]),
      `  Ended FAILED: ${n.failed}`,
      `  Ended UNKNOWN: ${n.unknown}`,
      `  Still in progress: ${n.inProgress}`,
      // The approvals that did not hold are not in "Approved by a person"; they say the action did not
      // run on its approval, not whether a person answered (ADR-027 §7.2 item 1).
      ...(n.invalidated === "0" ? [] : [`  Did not run, because it changed: ${n.invalidated}`]),
      ...(n.expired === "0" ? [] : [`  Did not run in time: ${n.expired}`]),
    );
    lines.push("", "Cost");
    if (costLines.length === 0) lines.push("  No cost recorded.");
    for (const c of costLines) {
      // The three amounts are disjoint parts of the cost, as the report page shows them; an action whose
      // cost is still pending is in none of them and is only counted (rule 7).
      lines.push(
        `  ${c.currency}`,
        `    Metered, not yet checked against a bill: ${c.metered}`,
        `    Of which self-reported: ${c.selfReported}`,
        `    Reconciled with the provider's bill: ${c.reconciled}`,
        `    Actions with cost pending: ${c.pending}`,
      );
    }
    if (n.x402 !== "0")
      lines.push(
        "",
        `x402 payments reported by agents: ${n.x402}. They are self-reported, in the asset's own units, and are not in the amounts above.`,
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
