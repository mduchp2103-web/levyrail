import { and, eq, sql } from "drizzle-orm";
import {
  type ChatDeliveryVerdict,
  type ClaimedChatDelivery,
  type Db,
  actionAgents,
  actionSnapshots,
  actions,
  anomalyAlerts,
  budgets,
  chatIdentities,
  claimChatDeliveries,
  contentErasedAt,
  finishChatDelivery,
  readChatAlertSwitch,
  verificationMismatches,
  withOrg,
} from "@levyrail/db";
import { readCapped } from "./resend-mail.js";
import { buildWeeklyMail } from "./weekly-email.js";
import {
  type DeliveryAttempt,
  type TelegramMessage,
  buildAnomalyNotice,
  buildApprovalMessage,
  buildKillSwitchNotice,
  buildMismatchAlert,
  classifyDelivery,
  renderAlertTelegram,
  renderNoticeTelegram,
  renderTelegram,
} from "@levyrail/notify";

// The sender of chat deliveries (docs/debut/f2-chat-approval-spec.md §3 and §5, hard rule 5).
// The claim of migration 0078 IS the record of the attempt: a claimed row already reads
// `unknown` and nothing claims it again. So this file only has to be honest about what happened:
//  - `retry` is written only when the provider proved nothing was sent (`classifyDelivery`), or
//    when this process never made the call at all;
//  - a call that threw, timed out or was cut is `unknown` and is never repeated;
//  - when even the verdict cannot be written, the row stays `unknown`/`no_answer_recorded`.

/** One `sendMessage` to one private chat. It reports what happened and never throws on purpose. */
export type TelegramSend = (chatId: string, message: TelegramMessage) => Promise<DeliveryAttempt>;

/** One plain-text e-mail to one address. `idempotencyKey` is the delivery's id, the same on every try. */
export interface MailMessage {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly idempotencyKey: string;
}

/** One send through the e-mail provider. It reports what happened and never throws on purpose. */
export type EmailSend = (mail: MailMessage) => Promise<DeliveryAttempt>;

export interface ChatSendDeps {
  readonly db: Db;
  /** Absent: no bot token is configured and every Telegram delivery ends `channel_not_available`. */
  readonly telegram?: TelegramSend | undefined;
  /** Absent: no e-mail provider is configured and every weekly report ends `channel_not_available`. */
  readonly email?: EmailSend | undefined;
  /** `LEVYRAIL_APP_ORIGIN`: `https://app.example.com`, no trailing slash. */
  readonly dashboardOrigin: string;
  /** The clock of the weekly report's week; the database's own unless a test gives one. */
  readonly now?: () => Date;
  /** True once the worker is told to stop: what the pass has claimed and not tried goes back. */
  readonly stopped?: (() => boolean) | undefined;
}

export interface ChatSendReport {
  sent: number;
  retry: number;
  unknown: number;
  failed: number;
  /** Verdicts that could not be written: those rows stay `unknown`. */
  unrecorded: number;
}

const obj = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** The Telegram body of the approval message of one claimed delivery, read as the org itself. */
async function approvalBody(
  deps: ChatSendDeps,
  d: ClaimedChatDelivery & { promptId: string; actionId: string },
): Promise<TelegramMessage | null> {
  const row = await withOrg(deps.db, d.orgId, async (tx) => {
    const [r] = await tx
      .select({
        type: actions.type,
        expiresAt: actions.expiresAt,
        agent: actionAgents.name,
        content: actionSnapshots.content,
        // The marker row, never the tombstone in the content (ADR-010 §2.4 point 1).
        erased: sql<boolean>`exists (select 1 from org_content_erasures e where e.org_id = ${actions.orgId})`,
      })
      .from(actions)
      .innerJoin(
        actionSnapshots,
        and(eq(actionSnapshots.orgId, actions.orgId), eq(actionSnapshots.actionId, actions.id)),
      )
      .innerJoin(
        actionAgents,
        and(eq(actionAgents.orgId, actions.orgId), eq(actionAgents.id, actions.agentId)),
      )
      .where(and(eq(actions.orgId, d.orgId), eq(actions.id, d.actionId)));
    return r;
  });
  // An erased org's content is not read to be sent out: the delivery ends `unrenderable`.
  if (row?.erased === true) return null;
  const content = obj(row?.content);
  const estimate = obj(content?.["estimate"]);
  const payload = obj(content?.["payload"]);
  const amount = estimate?.["amount_micros"];
  const currency = estimate?.["currency"];
  if (row === undefined || payload === null) return null;
  if (typeof amount !== "string" || typeof currency !== "string") return null;
  const summary = payload["summary"];
  const message = buildApprovalMessage({
    promptId: d.promptId,
    actionType: row.type,
    agentName: row.agent,
    estimate: { amount_micros: amount, currency },
    expiresAt: row.expiresAt.toISOString(),
    summary: typeof summary === "string" ? summary : null,
    payload,
    dashboardUrl: `${deps.dashboardOrigin}/actions/${encodeURIComponent(d.actionId)}`,
  });
  // The flag was fixed when the action was proposed (0077); the renderer can only take buttons
  // away, never add them.
  return renderTelegram({ ...message, buttons: message.buttons && d.withButtons === true });
}

/** What an alert delivery is about, read as the org itself. */
type AlertSource =
  | { kind: "anomaly_alert"; row: typeof anomalyAlerts.$inferSelect; currency: string | null }
  | {
      kind: "verification_mismatch";
      row: { actionId: string; type: string; claimedBy: string; failedChecks: string[]; at: Date };
    }
  | { kind: "kill_switch_on"; row: NonNullable<Awaited<ReturnType<typeof readChatAlertSwitch>>> };

/**
 * The source row of an alert delivery, or null (no such row in the org, or the org is erased).
 * `gone`: no live link of this org leads to that chat. A destination is the chat of a live link when
 * it is chosen (0075), so it is that again when it is used: asked here, in the read before the send.
 */
function readAlertSource(
  deps: ChatSendDeps,
  d: ClaimedChatDelivery,
): Promise<AlertSource | "gone" | null> {
  return withOrg(deps.db, d.orgId, async (tx): Promise<AlertSource | "gone" | null> => {
    const i = chatIdentities;
    const [live] = await tx
      .select({ id: i.id })
      .from(i)
      .where(
        and(
          eq(i.orgId, d.orgId),
          eq(i.provider, d.channel),
          eq(i.destination, d.destination),
          eq(i.state, "live"),
        ),
      )
      .limit(1);
    if (live === undefined) return "gone";
    // ADR-010 §2.4: nothing of an erased org is read to act on, so no alert is built.
    if ((await contentErasedAt(tx, d.orgId)) !== null) return null;
    if (d.kind === "anomaly_alert") {
      const [r] = await tx
        .select({ row: anomalyAlerts, currency: budgets.currency })
        .from(anomalyAlerts)
        .leftJoin(
          budgets,
          and(eq(budgets.orgId, anomalyAlerts.orgId), eq(budgets.id, anomalyAlerts.budgetId)),
        )
        .where(and(eq(anomalyAlerts.orgId, d.orgId), eq(anomalyAlerts.id, d.sourceId)));
      return r === undefined ? null : { kind: d.kind, row: r.row, currency: r.currency };
    }
    if (d.kind === "verification_mismatch") {
      const m = verificationMismatches;
      const [r] = await tx
        .select({
          actionId: m.actionId,
          type: actions.type,
          claimedBy: m.claimedBy,
          failedChecks: m.failedChecks,
          at: m.recordedAt,
        })
        .from(m)
        .innerJoin(actions, and(eq(actions.orgId, m.orgId), eq(actions.id, m.actionId)))
        .where(and(eq(m.orgId, d.orgId), eq(m.id, d.sourceId)));
      return r === undefined ? null : { kind: d.kind, row: r };
    }
    if (d.kind === "kill_switch_on") {
      // A tenant does not read a `system` switch row: 0100 answers for the org of `tx` only.
      const r = await readChatAlertSwitch(tx, { switchId: d.sourceId });
      return r === null ? null : { kind: d.kind, row: r };
    }
    return null;
  });
}

/** The Telegram body of an alert: rule, figures and a private link, never a payload. Throws if the row is refused. */
function alertBody(origin: string, src: AlertSource): TelegramMessage {
  const usage = `${origin}/usage`;
  if (src.kind === "anomaly_alert") {
    const r = src.row;
    return renderNoticeTelegram(
      buildAnomalyNotice({
        rule: r.rule,
        observed: r.observed,
        threshold: r.threshold,
        windowStart: r.windowStart.toISOString(),
        windowEnd: r.windowEnd.toISOString(),
        observedMicros: r.observedMicros === null ? null : r.observedMicros.toString(),
        limitMicros: r.limitMicros === null ? null : r.limitMicros.toString(),
        currency: src.currency,
        switchScope: r.switchScope,
        dashboardUrl: usage,
      }),
    );
  }
  if (src.kind === "verification_mismatch") {
    const r = src.row;
    if (r.claimedBy !== "report" && r.claimedBy !== "dispatch") throw new RangeError("claimed_by");
    return renderAlertTelegram(
      buildMismatchAlert({
        actionType: r.type,
        claimedBy: r.claimedBy,
        failedChecks: r.failedChecks,
        recordedAt: r.at.toISOString(),
        receiptUrl: `${origin}/actions/${encodeURIComponent(r.actionId)}/receipt`,
      }),
    );
  }
  return renderNoticeTelegram(
    buildKillSwitchNotice({
      scope: src.row.scope,
      actorKind: src.row.actorKind,
      occurredAt: src.row.occurredAt.toISOString(),
      dashboardUrl: usage,
    }),
  );
}

const ALERT_KINDS: ReadonlySet<string> = new Set([
  "anomaly_alert",
  "verification_mismatch",
  "kill_switch_on",
]);

/**
 * The weekly report e-mail (ADR-027 §2.5). Same rules as a chat message: the claim is the record of
 * the attempt, `retry` only when nothing left this process or the provider proved nothing was sent,
 * and a call that threw or was cut is `unknown`, never repeated (a second mail is a second disclosure).
 */
async function weeklyVerdict(
  deps: ChatSendDeps,
  d: ClaimedChatDelivery,
): Promise<ChatDeliveryVerdict> {
  const send = deps.email;
  if (send === undefined) return { result: "failed", reason: "channel_not_available" };
  let mail: Awaited<ReturnType<typeof buildWeeklyMail>>;
  try {
    mail = await buildWeeklyMail(deps.db, d.orgId, deps.dashboardOrigin, deps.now);
  } catch {
    // Nothing left this process.
    return { result: "retry", reason: "not_attempted" };
  }
  if (mail === null) return { result: "failed", reason: "unrenderable" };
  let attempt: DeliveryAttempt;
  try {
    attempt = await send({
      to: d.destination,
      subject: mail.subject,
      text: mail.text,
      idempotencyKey: d.deliveryId,
    });
  } catch {
    // The call was started and its fate is not known.
    attempt = { provider: "email", outcome: "network_error", stage: "after_connect" };
  }
  return verdictFrom(attempt);
}

async function verdictOf(deps: ChatSendDeps, d: ClaimedChatDelivery): Promise<ChatDeliveryVerdict> {
  if (d.channel === "email" && d.kind === "weekly_report") return weeklyVerdict(deps, d);
  const send = deps.telegram;
  // Slack and e-mail have no sender yet: prompts and alerts alike end here (a follow-up).
  if (d.channel !== "telegram" || send === undefined)
    return { result: "failed", reason: "channel_not_available" };
  let body: TelegramMessage | null;
  if (d.promptId !== null && d.actionId !== null) {
    // Only an approval prompt has a prompt and an action (a constraint of 0077).
    try {
      body = await approvalBody(deps, { ...d, promptId: d.promptId, actionId: d.actionId });
    } catch {
      // Nothing left this process: the only `retry` that is not the provider's own word.
      return { result: "retry", reason: "not_attempted" };
    }
  } else if (ALERT_KINDS.has(d.kind) && d.promptId === null && d.actionId === null) {
    let src: AlertSource | "gone" | null;
    try {
      src = await readAlertSource(deps, d);
    } catch {
      return { result: "retry", reason: "not_attempted" };
    }
    if (src === "gone") return { result: "failed", reason: "destination_gone" };
    // No row, an erased org, or a row the builders refuse: never sent, and not tried again.
    try {
      body = src === null ? null : alertBody(deps.dashboardOrigin, src);
    } catch {
      body = null;
    }
  } else return { result: "failed", reason: "channel_not_available" };
  if (body === null) return { result: "failed", reason: "unrenderable" };
  let attempt: DeliveryAttempt;
  try {
    attempt = await send(d.destination, body);
  } catch {
    // The call was started and its fate is not known.
    attempt = { provider: "telegram", outcome: "network_error", stage: "after_connect" };
  }
  return verdictFrom(attempt);
}

/** What `classifyDelivery` concluded, in the shape the queue writes. */
function verdictFrom(attempt: DeliveryAttempt): ChatDeliveryVerdict {
  const v = classifyDelivery(attempt);
  if (v.result === "sent")
    return v.messageRef === undefined
      ? { result: "unknown", reason: "unreadable_answer" }
      : { result: "sent", reason: v.reason, messageRef: v.messageRef };
  if (v.result === "retry")
    return v.retryAfterSeconds === undefined
      ? { result: "retry", reason: v.reason }
      : { result: "retry", reason: v.reason, retryAfterSeconds: v.retryAfterSeconds };
  return { result: v.result, reason: v.reason };
}

/**
 * Claims up to `limit` due deliveries (all orgs) and sends each once. One delivery that fails
 * never stops the others. The report holds counts only. A claim is already written as an attempt of
 * unknown fate, so at a stop the ones not yet tried are handed back (`not_attempted`): nothing left
 * this process for them, and they would otherwise never be sent.
 */
export async function sendChatDeliveries(deps: ChatSendDeps, limit = 20): Promise<ChatSendReport> {
  const report: ChatSendReport = { sent: 0, retry: 0, unknown: 0, failed: 0, unrecorded: 0 };
  const stopped = () => deps.stopped?.() === true;
  if (stopped()) return report;
  for (const d of await claimChatDeliveries(deps.db, limit)) {
    const verdict: ChatDeliveryVerdict = stopped()
      ? { result: "retry", reason: "not_attempted" }
      : await verdictOf(deps, d);
    try {
      const wrote = await finishChatDelivery(deps.db, {
        deliveryId: d.deliveryId,
        attempt: d.attempt,
        verdict,
      });
      report[wrote === "recorded" ? verdict.result : "unrecorded"] += 1;
    } catch {
      report.unrecorded += 1;
    }
  }
  return report;
}

const NOT_CONNECTED = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);
/** Telegram answers in a few hundred bytes; more than this is not its answer. */
const MAX_ANSWER_BYTES = 65_536;

/**
 * One method of the Bot API with the one Levyrail bot (`LEVYRAIL_TELEGRAM_BOT_TOKEN`, f2 §6):
 * `sendMessage` here, `editMessageText` in chat-edit.ts. The token is part of the URL, so no
 * error of this function is ever logged or rethrown: every failure becomes a `network_error`,
 * `connect` only when the error code proves that no connection was made.
 */
export function telegramMethod(
  token: string,
  method: "sendMessage" | "editMessageText",
  opts: { readonly timeoutMs?: number; readonly fetch?: typeof fetch } = {},
): (body: Readonly<Record<string, unknown>>) => Promise<DeliveryAttempt> {
  const call = opts.fetch ?? fetch;
  const url = `https://api.telegram.org/bot${token}/${method}`;
  return async (payload) => {
    try {
      const res = await call(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        redirect: "error",
        signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
      });
      const text = await readCapped(res, MAX_ANSWER_BYTES);
      let body: unknown = null;
      if (text !== null)
        try {
          body = JSON.parse(text) as unknown;
        } catch {
          body = null;
        }
      const after = obj(obj(body)?.["parameters"])?.["retry_after"];
      return {
        provider: "telegram",
        outcome: "response",
        status: res.status,
        body,
        ...(typeof after === "number" ? { retryAfterSeconds: after } : {}),
      };
    } catch (e) {
      const code = obj(obj(e)?.["cause"])?.["code"];
      return {
        provider: "telegram",
        outcome: "network_error",
        stage: typeof code === "string" && NOT_CONNECTED.has(code) ? "connect" : "after_connect",
      };
    }
  };
}

/** `sendMessage` to one private chat, through `telegramMethod`. */
export function telegramSender(
  token: string,
  opts: { readonly timeoutMs?: number; readonly fetch?: typeof fetch } = {},
): TelegramSend {
  const call = telegramMethod(token, "sendMessage", opts);
  return (chatId, message) => call({ chat_id: chatId, ...message });
}
