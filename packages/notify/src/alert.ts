// The alert of LEV-021 (docs/debut/f8-verification-mismatch-spec.md §4): an action was reported
// done, and the independent read-back does not see it. Built without a network or a database, from
// what `listVerificationMismatches` and the outbox body give: ids and check names only, never a
// payload or an evidence value. The link is the PRIVATE receipt page, which needs a signed-in
// person of the org (a forwarded message opens nothing to a stranger).

export interface MismatchAlertInput {
  actionType: string;
  /** Who claimed the success: the customer's result report, or Levyrail's own dispatch. */
  claimedBy: "report" | "dispatch";
  /** The checks of the plan whose result was `fail` in that run, in plan order. */
  failedChecks: readonly string[];
  /** ISO 8601 instant: when the mismatch was recorded (that run; a later one may differ). */
  recordedAt: string;
  /** Absolute https link to the receipt in the dashboard. */
  receiptUrl: string;
}

export interface AlertMessage {
  title: string;
  /** Plain-text lines, each `Label: value`; the renderers escape them. */
  lines: string[];
  receiptUrl: string;
}

const TYPE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){0,3}$/;
const CHECK = /^[a-z][a-z0-9_]{0,63}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const TITLE = "Reported done, but the read-back does not see it";

export function buildMismatchAlert(input: MismatchAlertInput): AlertMessage {
  const { failedChecks: checks } = input;
  if (checks.length < 1 || checks.length > 8 || !checks.every((c) => CHECK.test(c)))
    throw new RangeError("failedChecks must be 1 to 8 check names");
  const at = ISO.test(input.recordedAt) ? new Date(input.recordedAt) : null;
  if (at === null || Number.isNaN(at.getTime()))
    throw new RangeError("recordedAt must be an ISO 8601 instant in UTC");
  if (!/^https:\/\/[^\s]+$/.test(input.receiptUrl))
    throw new RangeError("receiptUrl must be an absolute https URL");
  const when = `${at.toISOString().slice(0, 10)} ${at.toISOString().slice(11, 16)} UTC`;
  return {
    title: TITLE,
    lines: [
      `Action: ${TYPE.test(input.actionType) ? input.actionType : "(unknown type)"}`,
      `Reported done by: ${
        input.claimedBy === "report" ? "the agent's result report" : "Levyrail's executor"
      }`,
      `Read back at: ${when}`,
      `Failed checks: ${checks.join(", ")}`,
    ],
    receiptUrl: input.receiptUrl,
  };
}

const html = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const slackEsc = html;
/** `Label: value` with the value in code (it is never markup, and never becomes a link). */
const split = (line: string): [string, string] => {
  const i = line.indexOf(": ");
  return [line.slice(0, i), line.slice(i + 2)];
};

export function renderAlertTelegram(a: AlertMessage) {
  const lines = [`<b>${html(a.title)}</b>`];
  for (const l of a.lines) {
    const [label, value] = split(l);
    lines.push(`${html(label)}: <code>${html(value)}</code>`);
  }
  return {
    text: lines.join("\n"),
    parse_mode: "HTML" as const,
    link_preview_options: { is_disabled: true as const },
    reply_markup: { inline_keyboard: [[{ text: "Open the receipt", url: a.receiptUrl }]] },
  };
}

export function renderAlertSlack(a: AlertMessage) {
  const body = a.lines
    .map((l) => {
      const [label, value] = split(l);
      return `*${slackEsc(label)}:* \`${slackEsc(value).replace(/`/g, "'")}\``;
    })
    .join("\n");
  return {
    text: `Levyrail: ${a.title.charAt(0).toLowerCase()}${a.title.slice(1)}`,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: `*${slackEsc(a.title)}*\n${body}` } },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            action_id: "lr_open_receipt",
            url: a.receiptUrl,
            text: { type: "plain_text", text: "Open the receipt" },
          },
        ],
      },
    ],
    unfurl_links: false as const,
    unfurl_media: false as const,
  };
}

export function renderAlertEmail(a: AlertMessage): { subject: string; text: string } {
  return {
    subject: `Levyrail: ${a.title.charAt(0).toLowerCase()}${a.title.slice(1)}`,
    text: [
      a.title,
      "",
      ...a.lines,
      "",
      `The receipt: ${a.receiptUrl}`,
      "(The link opens only for a signed-in person of the org.)",
    ].join("\n"),
  };
}
