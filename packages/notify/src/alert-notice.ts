// The chat alerts of feature 4 (docs/debut/f2-chat-approval-spec.md §5, f4-anomaly-kill-switch
// spec §2 and §4): an anomaly rule was met, and a kill switch turned on. "An alert carries the
// rule, the figures (formatted by packages/money) and a link, never a payload": built without a
// network or a database from the counts and ids of the alert or switch row. Every value is
// checked; the link is the PRIVATE dashboard page, which needs a signed-in person of the org.
import { type AlertField, alertInstant, isAlertUrl } from "./alert.js";
import { formatMicros } from "./format.js";

/** An alert of feature 4 as the renderers take it. */
export interface AlertNotice {
  title: string;
  /** The renderers escape them and put each value in code. */
  fields: AlertField[];
  /** One plain sentence after the fields. */
  footer: string;
  link: { text: string; url: string };
}

export type AnomalyRule = "spend_rate" | "failure_burst" | "overage" | "x402_report_mismatch";

export interface AnomalyNoticeInput {
  rule: string;
  /** A count; for `spend_rate` the whole per cent reached. */
  observed: number;
  threshold: number;
  /** ISO 8601 instants in UTC. */
  windowStart: string;
  windowEnd: string;
  /** `spend_rate` only: integer strings of micro-units, and the budget's currency. */
  observedMicros: string | null;
  limitMicros: string | null;
  currency: string | null;
  /** The scope of the switch this alert turned on, or null (alert only). */
  switchScope: string | null;
  /** Absolute https link to the usage and kill switch page of the dashboard. */
  dashboardUrl: string;
}

const RULE_TITLE: Record<AnomalyRule, string> = {
  spend_rate: "Anomaly: spend rate",
  failure_burst: "Anomaly: burst of failed actions",
  overage: "Anomaly: cost above its hold",
  x402_report_mismatch: "Anomaly: x402 report does not match",
};
const SWITCH_SCOPE: Record<string, string> = {
  org: "turned on for the whole org",
  api_key: "turned on for one API key",
};
const LINK_TEXT = "Open usage and kill switch";

const count = (v: unknown, min: number): string => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min)
    throw new RangeError("a count must be an integer");
  return String(v);
};
const instant = (iso: unknown): string => {
  const s = typeof iso === "string" ? alertInstant(iso) : null;
  if (s === null) throw new RangeError("an instant must be ISO 8601 in UTC");
  return s;
};
const link = (url: unknown): string => {
  if (typeof url !== "string" || !isAlertUrl(url))
    throw new RangeError("dashboardUrl must be a plain absolute https URL");
  return url;
};

export function buildAnomalyNotice(input: AnomalyNoticeInput): AlertNotice {
  const rule = input.rule as AnomalyRule;
  if (!Object.hasOwn(RULE_TITLE, rule)) throw new RangeError("unknown anomaly rule");
  const observed = count(input.observed, 0);
  const threshold = count(input.threshold, 1);
  const window = `${instant(input.windowStart)} to ${instant(input.windowEnd)}`;
  const url = link(input.dashboardUrl);
  const fields: AlertField[] = [];
  if (rule === "spend_rate") {
    const spent = formatMicros(input.observedMicros, input.currency);
    const limit = formatMicros(input.limitMicros, input.currency);
    if (spent === null || limit === null)
      throw new RangeError("spend_rate needs micro-unit amounts and a currency");
    fields.push(
      { label: "Held or spent in the window", value: spent },
      { label: "Monthly limit of the budget", value: limit },
      { label: "Share of the limit", value: `${observed}% (threshold ${threshold}%)` },
    );
  } else if (rule === "failure_burst")
    fields.push({
      label: "Actions of one API key that ended FAILED or UNKNOWN",
      value: `${observed} (threshold ${threshold})`,
    });
  else if (rule === "overage")
    fields.push({ label: "Operations metered above their hold", value: observed });
  else fields.push({ label: "Reports naming another party or asset", value: observed });
  fields.push({ label: "Window", value: window });
  const scope = input.switchScope;
  if (scope !== null && !Object.hasOwn(SWITCH_SCOPE, scope))
    throw new RangeError("unknown switch scope");
  fields.push({
    label: "Kill switch",
    value: scope === null ? "not turned on by this alert" : (SWITCH_SCOPE[scope] ?? ""),
  });
  return {
    title: RULE_TITLE[rule],
    fields,
    footer: "Counts only: the details are in the dashboard.",
    link: { text: LINK_TEXT, url },
  };
}

export interface KillSwitchNoticeInput {
  scope: string;
  /** Who turned it on, by kind: a person of the org or an anomaly rule. */
  actorKind: string;
  /** ISO 8601 instant in UTC. */
  occurredAt: string;
  /** Absolute https link to the usage and kill switch page of the dashboard. */
  dashboardUrl: string;
}

const SWITCH_BY: Record<string, string> = {
  user: "a person of the org",
  system: "an anomaly rule, automatically",
};

export function buildKillSwitchNotice(input: KillSwitchNoticeInput): AlertNotice {
  if (!Object.hasOwn(SWITCH_SCOPE, input.scope)) throw new RangeError("unknown switch scope");
  if (!Object.hasOwn(SWITCH_BY, input.actorKind)) throw new RangeError("unknown switch actor");
  return {
    title: "Kill switch on",
    fields: [
      {
        label: "Scope",
        value: input.scope === "org" ? "the whole org" : "one API key",
      },
      { label: "Turned on by", value: SWITCH_BY[input.actorKind] ?? "" },
      { label: "At", value: instant(input.occurredAt) },
    ],
    footer: "It stays on until a person of the org turns it off in the dashboard.",
    link: { text: LINK_TEXT, url: link(input.dashboardUrl) },
  };
}

const html = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The body of `sendMessage`: HTML, previews off, one link button, no callback data. */
export function renderNoticeTelegram(n: AlertNotice) {
  const lines = [`<b>${html(n.title)}</b>`];
  // each value in code: it is never markup and never becomes a link
  for (const f of n.fields) lines.push(`${html(f.label)}: <code>${html(f.value)}</code>`);
  lines.push("", html(n.footer));
  return {
    text: lines.join("\n"),
    parse_mode: "HTML" as const,
    link_preview_options: { is_disabled: true as const },
    reply_markup: { inline_keyboard: [[{ text: n.link.text, url: n.link.url }]] },
  };
}
