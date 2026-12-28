import { and, eq } from "drizzle-orm";
import {
  type ChatPromptEditVerdict,
  type ClaimedChatPromptEdit,
  type Db,
  actions,
  claimChatPromptEdits,
  contentErasedAt,
  finishChatPromptEdit,
  withOrg,
} from "@levyrail/db";
import {
  type DeliveryAttempt,
  ENDED_TEXT,
  type TelegramMessage,
  classifyDelivery,
} from "@levyrail/notify";
import { telegramMethod } from "./chat-send.js";
import { errorLabel } from "./error-label.js";

// The editor of sent approval prompts (docs/debut/f2-chat-approval-spec.md §3 and §5, migration
// 0103). Once an action is no longer pending, each message that offered it is replaced by fixed
// words and the action's status as it is now, without buttons. An edit writes the same message
// however often it is made, so unlike a send (hard rule 5) a call whose fate is unknown is simply
// tried again, within the limits of `finish_chat_prompt_edit` (five attempts, 24 hours).

/** One `editMessageText` of one message. It reports what happened and never throws on purpose. */
export type TelegramEdit = (
  chatId: string,
  messageId: string,
  message: TelegramMessage,
) => Promise<DeliveryAttempt>;

export interface ChatEditDeps {
  readonly db: Db;
  /** Absent: no bot token is configured and every Telegram edit ends `channel_not_available`. */
  readonly telegram?: TelegramEdit | undefined;
  /** The clock of the edit (tests); defaults to now. */
  readonly now?: () => Date;
}

export interface ChatEditReport {
  done: number;
  retry: number;
  failed: number;
  /** Verdicts that could not be written (stale, or the write failed): the lease runs out. */
  unrecorded: number;
}

/** The fixed words of each status an action can leave PENDING for. Any other: not edited. */
const WORDS: Readonly<Record<string, string>> = {
  AUTHORIZED: "Approved.",
  REJECTED: "Rejected.",
  DENIED: "Denied: nothing was approved.",
  EXPIRED: ENDED_TEXT.expired,
  CANCELLED: ENDED_TEXT.cancelled,
  INVALIDATED: ENDED_TEXT.invalidated,
};
/**
 * F8-9: an edit is made once per message (0103), so an approved prompt is never edited again when
 * the action is cancelled, expires or is invalidated before it runs. It says so.
 */
const AFTER_APPROVAL =
  "It can still be cancelled, expire or be invalidated before it runs. The dashboard shows its current state.";
const TYPE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){0,3}$/;
const MESSAGE_ID = /^[1-9][0-9]{0,14}$/;
const html = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** `2026-12-28 18:31 UTC`: the minute the status was read. */
const minuteUtc = (at: Date): string => `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;

/**
 * The edited message: the action's type and status, when that status was read, fixed words, no
 * payload, no buttons. `at` is the time of the read (the edit is made once, F8-9).
 */
export function renderPromptEdit(type: string, status: string, at: Date): TelegramMessage | null {
  const words = WORDS[status];
  if (words === undefined) return null;
  return {
    text: [
      "<b>Approval closed</b>",
      `Action: <code>${html(TYPE.test(type) ? type : "(unknown type)")}</code>`,
      `Status: <code>${html(status)}</code>`,
      `Status as of ${minuteUtc(at)}`,
      "",
      html(words),
      ...(status === "AUTHORIZED" ? [html(AFTER_APPROVAL)] : []),
    ].join("\n"),
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: [] },
  };
}

/** The type and status of the action, read as the org itself; `erased` when the org is. */
function readAction(
  db: Db,
  e: ClaimedChatPromptEdit,
): Promise<{ type: string; status: string } | "erased" | null> {
  return withOrg(db, e.orgId, async (tx) => {
    // ADR-010 §2.4: nothing of an erased org is read to act on.
    if ((await contentErasedAt(tx, e.orgId)) !== null) return "erased";
    const [r] = await tx
      .select({ type: actions.type, status: actions.authorizationStatus })
      .from(actions)
      .where(and(eq(actions.orgId, e.orgId), eq(actions.id, e.actionId)));
    return r ?? null;
  });
}

const description = (a: DeliveryAttempt): string => {
  if (a.outcome !== "response" || typeof a.body !== "object" || a.body === null) return "";
  const d = (a.body as Record<string, unknown>)["description"];
  return typeof d === "string" ? d.toLowerCase() : "";
};

async function verdictOf(
  deps: ChatEditDeps,
  e: ClaimedChatPromptEdit,
): Promise<ChatPromptEditVerdict> {
  const edit = deps.telegram;
  // Slack has no sender in the worker yet: its edits end here, as its sends do.
  if (e.channel !== "telegram" || edit === undefined)
    return { result: "failed", reason: "channel_not_available" };
  if (!MESSAGE_ID.test(e.providerMessageId)) return { result: "failed", reason: "unrenderable" };
  let action: Awaited<ReturnType<typeof readAction>>;
  try {
    action = await readAction(deps.db, e);
  } catch {
    return { result: "retry", reason: "not_attempted" };
  }
  if (action === "erased") return { result: "failed", reason: "content_erased" };
  const body =
    action === null
      ? null
      : renderPromptEdit(action.type, action.status, (deps.now ?? (() => new Date()))());
  if (body === null) return { result: "failed", reason: "unrenderable" };
  let attempt: DeliveryAttempt;
  try {
    attempt = await edit(e.destination, e.providerMessageId, body);
  } catch {
    attempt = { provider: "telegram", outcome: "network_error", stage: "after_connect" };
  }
  const v = classifyDelivery(attempt);
  if (v.result === "sent") return { result: "done", reason: "ok" };
  if (v.result === "failed") {
    // The message already reads so: the edit is made.
    if (description(attempt).includes("message is not modified"))
      return { result: "done", reason: "not_modified" };
    if (description(attempt).includes("message to edit not found"))
      return { result: "failed", reason: "message_not_found" };
    return { result: "failed", reason: "refused" };
  }
  // `retry` and `unknown` alike: repeating an edit is safe.
  return v.retryAfterSeconds === undefined
    ? { result: "retry", reason: v.reason }
    : { result: "retry", reason: v.reason, retryAfterSeconds: v.retryAfterSeconds };
}

/**
 * Claims up to `limit` due edits (all orgs, no org context) and makes each once. One edit that
 * fails never stops the others. The report holds counts only.
 */
export async function runChatPromptEdits(deps: ChatEditDeps, limit = 20): Promise<ChatEditReport> {
  const report: ChatEditReport = { done: 0, retry: 0, failed: 0, unrecorded: 0 };
  for (const e of await claimChatPromptEdits(deps.db, limit)) {
    const verdict = await verdictOf(deps, e);
    try {
      const wrote = await finishChatPromptEdit(deps.db, {
        editId: e.editId,
        attempt: e.attempt,
        verdict,
      });
      report[wrote === "recorded" ? verdict.result : "unrecorded"] += 1;
    } catch {
      report.unrecorded += 1;
    }
  }
  return report;
}

/** `editMessageText` with the process's bot, through `telegramMethod`. */
export function telegramEditor(
  token: string,
  opts: { readonly timeoutMs?: number; readonly fetch?: typeof fetch } = {},
): TelegramEdit {
  const call = telegramMethod(token, "editMessageText", opts);
  return (chatId, messageId, message) =>
    call({ chat_id: chatId, message_id: Number(messageId), ...message });
}

/** One pass of the editor for the loop: it never throws, and logs counts or a class only. */
export async function editPassLogged(deps: ChatEditDeps): Promise<void> {
  try {
    const r = await runChatPromptEdits(deps);
    if (r.done + r.retry + r.failed + r.unrecorded > 0)
      console.log(
        `worker chat edit: done=${String(r.done)} retry=${String(r.retry)} failed=${String(r.failed)} unrecorded=${String(r.unrecorded)}`,
      );
  } catch (e) {
    console.error(`worker chat edit failed: ${errorLabel(e)}`);
  }
}
