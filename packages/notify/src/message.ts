import { formatMicros } from "./format.js";

// The approval message of docs/debut/f2-chat-approval-spec.md §3, built without a network or a
// database. Rules it keeps by construction:
//  - buttons only for the types of the table, and only when every decisive field is present, well
//    formed and shown IN FULL; anything else downgrades the message to "Open in dashboard";
//  - a payload field outside the table is never read, so it can never be shown;
//  - the agent's `summary` is marked as the agent's own words, cut and cleaned, never trusted;
//  - link previews are off.

export type EndedState =
  "approved" | "rejected" | "expired" | "cancelled" | "invalidated" | "decided_in_dashboard";

export interface ApprovalMessageInput {
  /** The opaque id of the `approval_prompts` row: the only thing a button carries. */
  promptId: string;
  actionType: string;
  agentName: string;
  estimate: { amount_micros: string; currency: string };
  /** ISO 8601 instant. */
  expiresAt: string;
  /** The agent's own words, if it gave any. */
  summary: string | null;
  payload: Readonly<Record<string, unknown>>;
  /** Absolute https link to the action in the dashboard. */
  dashboardUrl: string;
  /** Set when the action has ended: the message is edited to say so and the buttons go. */
  ended?: EndedState;
}

export interface MessageField {
  label: string;
  value: string;
  /** Rendered as code (never interpreted). */
  code: boolean;
}

export interface ApprovalMessage {
  promptId: string;
  /** True only for a type of the table whose decisive fields are all shown below. */
  buttons: boolean;
  title: string;
  fields: MessageField[];
  summary: string | null;
  dashboardUrl: string;
  ended: EndedState | null;
}

export const PROMPT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TYPE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){0,3}$/;
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
const REASONS = ["duplicate", "fraudulent", "requested_by_customer"];
const PAYMENT = /^(pi|ch|py)_[A-Za-z0-9]{1,64}$/;
const SHOP = /^[a-z0-9][a-z0-9-]{0,60}\.myshopify\.com$/;
const ORDER = /^[A-Za-z0-9_-]{1,64}$/;
const ACCOUNT = /^[A-Za-z0-9_-]{1,64}$/;
// Printable ASCII only, minus what would break a code span or a link (ADR-013 §2.2): an IDN host
// must already be punycode, and no bidi, format, zero-width or control character can reorder,
// hide or break what the person reads.
const SHOWABLE_URL = /^https:\/\/[\x21-\x7E]{1,2040}$/;
const UNSHOWABLE_IN_URL = /[`<>"\\^{|}]/;
const SUMMARY_MAX = 300;

/** Free text of the agent: no control or format characters, one line, bounded. */
export function cleanText(text: string, max: number): string {
  const one = text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(one);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : one;
}

const obj = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

function amountField(payload: Readonly<Record<string, unknown>>): MessageField | null {
  const a = obj(payload["amount"]);
  const shown = a === null ? null : formatMicros(a["amount_micros"], a["currency"]);
  return shown === null ? null : { label: "Amount", value: shown, code: true };
}

const HEX64 = /^[0-9a-f]{64}$/;
const CHECK_SHOWN_MAX = 2400;

/** Characters a chat renderer writes for a text: `&` is escaped as `&amp;` in Slack and Telegram. */
const chatLength = (t: string): number => t.length + 4 * (t.split("&").length - 1);

/** ADR-006 A1 §7.2 item 1: the host name, case folded by the parser, without one trailing dot. */
const hostName = (u: string): string => new URL(u).hostname.replace(/\.$/, "");

/**
 * The `http_check` an agent declared for an `http.request` (ADR-006 A1 §7.2 item 4). `[]` when none
 * is declared; `null` when one is declared but cannot be shown whole (then the message has no
 * buttons and the approval stays on the dashboard). A check that cannot verify the action is shown
 * with the reason: another host than the action's, or no content compared.
 */
function checkFields(v: unknown, actionUrl: string): MessageField[] | null {
  if (v === undefined) return [];
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const c = v as Record<string, unknown>;
  const e = c["expect"];
  if (c["check"] !== "http_check" || typeof e !== "object" || e === null || Array.isArray(e))
    return null;
  const x = e as Record<string, unknown>;
  const url = c["url"];
  if (typeof url !== "string" || !SHOWABLE_URL.test(url) || UNSHOWABLE_IN_URL.test(url))
    return null;
  if (/[?#]/.test(url)) return null;
  const status = x["status"];
  if (typeof status !== "number" || !Number.isInteger(status) || status < 200 || status > 299)
    return null;
  const contains = x["body_contains"];
  if (
    contains !== undefined &&
    (typeof contains !== "string" ||
      !/^[\x20-\x7E]{1,256}$/.test(contains) ||
      UNSHOWABLE_IN_URL.test(contains))
  )
    return null;
  const sha = x["body_sha256"];
  if (sha !== undefined && (typeof sha !== "string" || !HEX64.test(sha))) return null;
  // one chat message holds at most 3000 characters in Slack and 4096 in Telegram: a check that would
  // not fit next to the action's own URL is not shown, so there are no buttons (never a message the
  // provider refuses, and never a part of the check cut off)
  // (counted as the renderers write it: an `&` takes 5 characters, `&amp;`)
  const shownLength =
    chatLength(actionUrl) +
    chatLength(url) +
    (typeof contains === "string" ? chatLength(contains) : 0);
  if (shownLength > CHECK_SHOWN_MAX) return null;
  let sameHost: boolean;
  try {
    sameHost = hostName(url) === hostName(actionUrl);
  } catch {
    return null;
  }
  const reasons = [
    ...(sameHost ? [] : ["it does not read the action's own host"]),
    ...(contains === undefined && sha === undefined ? ["it compares no content"] : []),
  ];
  const expects = [
    `status ${status}`,
    ...(typeof contains === "string" ? [`body contains "${contains}"`] : []),
    ...(typeof sha === "string" ? [`body sha256 ${sha}`] : []),
  ];
  return [
    { label: "Check URL", value: url, code: true },
    { label: "Check expects", value: expects.join("; "), code: true },
    ...(reasons.length === 0
      ? []
      : [
          {
            label: "About this check",
            value: `This check cannot verify the action: ${reasons.join("; ")}.`,
            code: false,
          },
        ]),
  ];
}

/** `null` means: not every decisive field can be shown in full, so no buttons. */
function decisiveFields(
  type: string,
  payload: Readonly<Record<string, unknown>>,
): MessageField[] | null {
  const p = payload;
  const text = (k: string): string | null => (typeof p[k] === "string" ? p[k] : null);
  const optionalAccount = (): MessageField[] | null => {
    if (p["account"] === undefined) return [];
    const account = text("account");
    return account !== null && ACCOUNT.test(account)
      ? [{ label: "Account", value: account, code: true }]
      : null;
  };
  if (type === "http.request") {
    const method = text("method");
    const url = text("url");
    if (method === null || !METHODS.includes(method)) return null;
    // the contract has no query and no fragment: a URL that has one is not shown, so no buttons
    if (url === null || !SHOWABLE_URL.test(url) || UNSHOWABLE_IN_URL.test(url) || /[?#]/.test(url))
      return null;
    const bound = p["body_sha256"];
    if (bound !== undefined && (typeof bound !== "string" || !HEX64.test(bound))) return null;
    // ADR-006 A1 §7.2 item 4: the declared check is shown, whole, or there are no buttons
    const checked = checkFields(p["verification"], url);
    if (checked === null) return null;
    return [
      { label: "Method", value: method, code: true },
      { label: "URL", value: url, code: true },
      {
        label: "Body bound",
        value: typeof bound === "string" ? `yes (${bound.slice(0, 8)}…)` : "no",
        code: false,
      },
      ...checked,
    ];
  }
  if (type === "stripe.refund") {
    const pi = text("payment_intent");
    const charge = text("charge");
    if ((pi === null) === (charge === null)) return null; // exactly one
    const id = pi ?? charge ?? "";
    if (!PAYMENT.test(id)) return null;
    const amount = amountField(p);
    const reason = text("reason");
    const account = optionalAccount();
    if (amount === null || account === null || reason === null || !REASONS.includes(reason))
      return null;
    return [
      { label: pi !== null ? "Payment intent" : "Charge", value: id, code: true },
      amount,
      { label: "Reason", value: reason, code: true },
      ...account,
    ];
  }
  if (type === "shopify.refund_order") {
    const shop = text("shop");
    const order = text("order_id");
    const amount = amountField(p);
    const account = optionalAccount();
    if (shop === null || !SHOP.test(shop) || order === null || !ORDER.test(order)) return null;
    if (amount === null || account === null) return null;
    return [
      { label: "Shop", value: shop, code: true },
      { label: "Order", value: order, code: true },
      amount,
      ...account,
    ];
  }
  return null;
}

const SLACK_SECTION_MAX = 3000;

/** The fields as Slack writes them (`slack.ts`): a line each, `&`, `<` and `>` escaped (F14-20). */
const sectionLength = (title: string, fields: readonly MessageField[]): number =>
  fields.reduce(
    (n, f) =>
      n +
      1 +
      `*${f.label}:* `.length +
      (f.code ? 2 : 0) +
      f.value.replace(/&/g, "&amp;").replace(/[<>]/g, "&lt;").length,
    `*${title}*`.length,
  );

export function buildApprovalMessage(input: ApprovalMessageInput): ApprovalMessage {
  if (!PROMPT_ID.test(input.promptId)) throw new RangeError("promptId must be a lower-case uuid");
  if (!/^https:\/\/[^\s]+$/.test(input.dashboardUrl))
    throw new RangeError("dashboardUrl must be an absolute https URL");
  const type = TYPE.test(input.actionType) ? input.actionType : "(unknown type)";
  const estimate = formatMicros(input.estimate.amount_micros, input.estimate.currency);
  const expires = Date.parse(input.expiresAt);
  const title = input.ended === undefined ? "Approval needed" : "Approval closed";
  const common: MessageField[] = [
    { label: "Action", value: type, code: true },
    // the agent's own text: shown as code so no chat app links it or reads it as formatting
    { label: "Agent", value: cleanText(input.agentName, 80) || "(unnamed)", code: true },
    // an estimate that cannot be formatted is said so: never shown as 0
    { label: "Estimate", value: estimate ?? "unavailable", code: estimate !== null },
    {
      label: "Expires",
      value: Number.isNaN(expires) ? "unknown" : new Date(expires).toISOString(),
      code: false,
    },
  ];
  const shown = input.ended === undefined ? decisiveFields(type, input.payload) : null;
  // founder, 6/12 (D1): a limit set on chat approval checks the DECLARED estimate, nothing else
  const whole: MessageField[] | null =
    shown === null
      ? null
      : [
          ...common,
          ...shown,
          { label: "Chat limit", value: "checks the declared estimate only", code: false },
        ];
  // A message the provider would refuse is not built: no buttons, read it in the dashboard.
  const buttons = whole !== null && sectionLength(title, whole) <= SLACK_SECTION_MAX;
  const summary = input.summary === null ? null : cleanText(input.summary, SUMMARY_MAX) || null;
  return {
    promptId: input.promptId,
    buttons,
    title,
    fields: buttons ? whole : common,
    summary,
    dashboardUrl: input.dashboardUrl,
    ended: input.ended ?? null,
  };
}

export const ENDED_TEXT: Readonly<Record<EndedState, string>> = {
  approved: "Approved here.",
  rejected: "Rejected here.",
  expired: "Expired: nothing was approved.",
  cancelled: "Cancelled: nothing was approved.",
  invalidated: "The action changed after this message: nothing was approved. Open the dashboard.",
  decided_in_dashboard: "Decided in the dashboard.",
};

/** The closed answers to a press (spec §4 step 6); shown to the person who pressed. */
export const PRESS_ANSWERS = {
  approved: "Approved.",
  rejected: "Rejected.",
  already_decided: "Already decided: nothing more was done.",
  not_pending: "This action is no longer pending. Open the dashboard.",
  snapshot_mismatch: "The action changed: nothing was approved. Open the dashboard.",
  action_expired: "This action has expired.",
  account_locked: "The account is locked. Open the dashboard.",
  above_ceiling: "Above the limit for chat approval. Open the dashboard.",
  chat_off: "Approval in chat is off for this account. Open the dashboard.",
  not_allowed: "This button cannot be used by you.",
} as const;
export type PressResult = keyof typeof PRESS_ANSWERS;

// ---- what a button carries ------------------------------------------------------------------

export type PressDecision = "approve" | "reject";

/** Telegram callback data (64 bytes at most): `lr:a:<prompt id>` / `lr:r:<prompt id>`. */
export const telegramCallbackData = (d: PressDecision, promptId: string): string =>
  `lr:${d === "approve" ? "a" : "r"}:${promptId}`;

export function parseTelegramCallbackData(
  data: unknown,
): { decision: PressDecision; promptId: string } | null {
  if (typeof data !== "string") return null;
  const m = /^lr:([ar]):([0-9a-f-]{36})$/.exec(data);
  if (m === null || !PROMPT_ID.test(m[2] ?? "")) return null;
  return { decision: m[1] === "a" ? "approve" : "reject", promptId: m[2] ?? "" };
}

export const SLACK_ACTION_IDS = { approve: "lr_approve", reject: "lr_reject" } as const;

/** Slack: the action id says the decision and the button's `value` is the prompt id. */
export function parseSlackAction(
  actionId: unknown,
  value: unknown,
): { decision: PressDecision; promptId: string } | null {
  if (typeof value !== "string" || !PROMPT_ID.test(value)) return null;
  if (actionId === SLACK_ACTION_IDS.approve) return { decision: "approve", promptId: value };
  if (actionId === SLACK_ACTION_IDS.reject) return { decision: "reject", promptId: value };
  return null;
}
