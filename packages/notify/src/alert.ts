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

export interface AlertField {
  label: string;
  value: string;
}

export interface AlertMessage {
  title: string;
  /** The fields; the renderers escape them and put each value in code. */
  fields: AlertField[];
  /** The same fields as plain `Label: value` lines (the e-mail body). */
  lines: string[];
  receiptUrl: string;
}

const TYPE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){0,3}$/;
const CHECK = /^[a-z][a-z0-9_]{0,63}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const TITLE = "Reported done, but the read-back does not see it";
const THAT_RUN = "A later run may differ.";
const MAX_CHECKS = 8;
// Slack refuses a section over 3000 characters and Telegram a message over 4096 (R3-4): every
// shown value is bounded, so both stay far below. The contract's longest type is 97 characters (`ActionTypeName`).
const MAX_TYPE = 128;
// The link a person opens: printable ASCII only, nothing that breaks a code span, a tag or a
// reader's eye (bidi, zero-width), and no userinfo (`https://app@evil.example` is evil.example).
const RECEIPT_URL = /^https:\/\/[\x21-\x7E]{1,2040}$/;
const UNSHOWABLE_IN_URL = /[`<>"\\^{|}]/;

/** A plain absolute https link a person may open (no userinfo, nothing that breaks markup). */
export function isAlertUrl(url: string): boolean {
  return RECEIPT_URL.test(url) && !UNSHOWABLE_IN_URL.test(url) && !/^https:\/\/[^/]*@/.test(url);
}

/** `YYYY-MM-DD HH:MM UTC` of an ISO 8601 instant in UTC; null for anything else or an impossible one. */
export function alertInstant(iso: string): string | null {
  const at = ISO.test(iso) ? new Date(iso) : null;
  // an impossible instant (30 February, 24:00) is refused, not shifted to another day
  if (
    at === null ||
    Number.isNaN(at.getTime()) ||
    at.toISOString().slice(0, 19) !== iso.slice(0, 19)
  )
    return null;
  return `${at.toISOString().slice(0, 10)} ${at.toISOString().slice(11, 16)} UTC`;
}

export function buildMismatchAlert(input: MismatchAlertInput): AlertMessage {
  const { failedChecks: checks } = input;
  if (checks.length < 1) throw new RangeError("a mismatch has at least one failed check");
  // An odd name or a long list degrades, never drops the alert.
  const shown = checks.slice(0, MAX_CHECKS).map((c) => (CHECK.test(c) ? c : "(unnamed check)"));
  if (checks.length > MAX_CHECKS) shown.push(`+${String(checks.length - MAX_CHECKS)} more`);
  const when = alertInstant(input.recordedAt);
  if (when === null) throw new RangeError("recordedAt must be an ISO 8601 instant in UTC");
  const url = input.receiptUrl;
  if (!isAlertUrl(url)) throw new RangeError("receiptUrl must be a plain absolute https URL");
  const fields: AlertField[] = [
    {
      label: "Action",
      value:
        input.actionType.length <= MAX_TYPE && TYPE.test(input.actionType)
          ? input.actionType
          : "(unknown type)",
    },
    {
      label: "Reported done by",
      value: input.claimedBy === "report" ? "the agent's result report" : "Levyrail's executor",
    },
    { label: "Read back at", value: when },
    { label: "Failed checks", value: shown.join(", ") },
  ];
  return {
    title: TITLE,
    fields,
    lines: fields.map((f) => `${f.label}: ${f.value}`),
    receiptUrl: url,
  };
}

const html = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const slackEsc = html;

export function renderAlertTelegram(a: AlertMessage) {
  const lines = [`<b>${html(a.title)}</b>`];
  // each value in code: it is never markup and never becomes a link
  for (const f of a.fields) lines.push(`${html(f.label)}: <code>${html(f.value)}</code>`);
  lines.push("", THAT_RUN);
  return {
    text: lines.join("\n"),
    parse_mode: "HTML" as const,
    link_preview_options: { is_disabled: true as const },
    reply_markup: { inline_keyboard: [[{ text: "Open the receipt", url: a.receiptUrl }]] },
  };
}

export function renderAlertSlack(a: AlertMessage) {
  const body = a.fields
    .map((f) => `*${slackEsc(f.label)}:* \`${slackEsc(f.value).replace(/`/g, "'")}\``)
    .join("\n");
  return {
    text: `Levyrail: ${a.title.charAt(0).toLowerCase()}${a.title.slice(1)}`,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: `*${slackEsc(a.title)}*\n${body}` } },
      { type: "context", elements: [{ type: "mrkdwn", text: THAT_RUN }] },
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

// SMTP (RFC 5321 §4.5.3.1.6) allows 1000 octets a line with its CRLF, and an alert's link may be 2048
// characters. A long link moves to a line of its own; one that still does not fit is left out, never
// the alert.
const MAX_EMAIL_LINE = 998;

export function renderAlertEmail(a: AlertMessage): { subject: string; text: string } {
  const inline = `The receipt: ${a.receiptUrl}`;
  const link =
    inline.length <= MAX_EMAIL_LINE
      ? [inline]
      : a.receiptUrl.length <= MAX_EMAIL_LINE
        ? ["The receipt:", a.receiptUrl]
        : null;
  return {
    subject: `Levyrail: ${a.title.charAt(0).toLowerCase()}${a.title.slice(1)}`,
    text: [
      a.title,
      "",
      ...a.lines,
      THAT_RUN,
      "",
      ...(link === null
        ? ["The receipt's link is too long for an e-mail. Open the receipt in the dashboard."]
        : [...link, "(The link opens only for a signed-in person of the org.)"]),
    ].join("\n"),
  };
}
