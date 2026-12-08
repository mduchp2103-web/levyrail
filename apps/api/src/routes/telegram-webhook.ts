// The Telegram webhook: linking (slice 1) and button presses (slice 2) (docs/debut/
// f2-chat-approval-spec.md §2 step 2, §4, §7). `POST /internal/chat/telegram` is called by Telegram, not by a customer: it is not in the
// public OpenAPI document or the SDKs, and it carries no credential. What it trusts, in order:
//
// 1. `X-Telegram-Bot-Api-Secret-Token`, compared in constant time with the webhook secret. A bad or
//    missing one is 401: nothing is read, written or logged.
// 2. The provider's own fields: the account is `message.from.id`, the destination the private
//    chat `message.chat.id`. Only `/start <code>` in a private chat with that same account links;
//    a group, a channel, a bot or any other message writes nothing.
//
// A press (`callback_query`) is decided as in §4: the button's data names the prompt only; whose
// prompt it is comes from `resolve_chat_press` with the pressing account (`callback_query.from.id`),
// never from the body; the decision runs in that org as that user, in one transaction that locks
// the prompt first, with the hash stored with the prompt. The answer is Telegram's
// `answerCallbackQuery` with one text of the closed list; the message itself is edited by the
// worker when the action ends (§3).
//
// The code is redeemed by the database (`redeem_chat_link_code`, no org context: the code is the
// only thing that names the user), as an HMAC under the server's key; a wrong code is counted there
// and, past the limits, the bot answers nothing. The answer is always 200 so that Telegram never
// replays an update (a database error included: it is logged by its code and answered with
// nothing, and the person sends or presses again); the bot's reply rides in the webhook answer (Telegram's "method in the
// response"), so this route makes no outbound call and needs no bot token.
import {
  type ChatPressOutcomeName,
  decideByChatPress,
  redeemChatLinkCode,
  resolveChatPress,
  withOrg,
} from "@levyrail/db";
import {
  PRESS_ANSWERS,
  type PressResult,
  parseTelegramCallbackData,
  verifyTelegramSecret,
} from "@levyrail/notify";
import type { Context, Hono } from "hono";
import type { Env } from "../auth.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { readBounded } from "./actions.js";
import type { ChatRouteDeps } from "./chat.js";
import { chatCodeHmac, normalizeChatLinkCode } from "./chat-code.js";

export const TELEGRAM_WEBHOOK_PATH = "/internal/chat/telegram";
/** An update is a few KiB; anything larger is not one this route reads. */
const MAX_BODY = 64 * 1024;
/** A code is 10 characters; more than this is not worth a database call. */
const MAX_CODE = 64;
const MAX_LABEL = 64;
/** `/start`, optionally `@bot`, then the code, which may hold spaces (one line). */
const START = /^\/start(?:@[A-Za-z0-9_]{1,64})?(?:\s+(\S.*?))?\s*$/;

export interface TelegramWebhookDeps {
  /** `LEVYRAIL_TELEGRAM_WEBHOOK_SECRET`: the value set with `setWebhook(secret_token)`. */
  readonly webhookSecret: string;
}

export const TELEGRAM_TEXT = {
  pending:
    "This Telegram account is linked. Confirm it in the Levyrail dashboard (Settings, Notifications) before it can approve anything.",
  invalid:
    "This code is not valid. A code works once, for 10 minutes: make a new one in the Levyrail dashboard.",
  howTo: "To link this account, make a code in the Levyrail dashboard and send /start <code> here.",
} as const;

const obj = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

/** `@username`, else the first name: plain text, no control or format characters, 1 to 64. */
export function telegramLabel(from: Record<string, unknown>): string {
  const clean = (s: unknown) =>
    typeof s === "string" ? s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim() : "";
  const user = clean(from["username"]);
  const raw = user !== "" ? `@${user}` : clean(from["first_name"]);
  const cut = Array.from(raw).slice(0, MAX_LABEL).join("").trim();
  return cut === "" ? "Telegram account" : cut;
}

const reply = (c: Context<Env>, chatId: number, text: string) =>
  c.json({
    method: "sendMessage",
    chat_id: chatId,
    text,
    link_preview_options: { is_disabled: true },
  });
const nothing = (c: Context<Env>) => c.body(null, 200);
const answer = (c: Context<Env>, queryId: string, result: PressResult) =>
  c.json({
    method: "answerCallbackQuery",
    callback_query_id: queryId,
    text: PRESS_ANSWERS[result],
  });

/**
 * The answer to a press (§4 steps 5, 6). A later press of either button answers the first
 * outcome: `already_decided` after a decision here, else the same refusal (expired, no longer
 * pending, changed).
 */
export function pressResult(outcome: ChatPressOutcomeName, first: boolean): PressResult {
  if (!first && (outcome === "approved" || outcome === "rejected")) return "already_decided";
  // The identity died between the two steps: as for a press of someone else.
  return outcome === "identity_not_live" ? "not_allowed" : outcome;
}

/** A Telegram account id: a positive safe integer. */
const accountId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

export function registerTelegramWebhook(
  app: Hono<Env>,
  deps: ApiDeps,
  chat: ChatRouteDeps,
  telegram: TelegramWebhookDeps,
): void {
  app.post(TELEGRAM_WEBHOOK_PATH, async (c) => {
    if (
      !verifyTelegramSecret(c.req.header("X-Telegram-Bot-Api-Secret-Token"), telegram.webhookSecret)
    )
      return problemResponse(c, "unauthorized");
    try {
      return await handle(c);
    } catch (cause) {
      // Only the database's error code: its message may quote a value of the update.
      const code = (cause as { code?: unknown } | null)?.code;
      deps.logger?.error(
        "telegram webhook: database error",
        typeof code === "string" ? code : undefined,
      );
      return nothing(c);
    }
  });

  const handle = async (c: Context<Env>): Promise<Response> => {
    const raw = await readBounded(c.req.raw, MAX_BODY);
    if (raw === null) return nothing(c);
    let update: unknown;
    try {
      update = JSON.parse(raw);
    } catch {
      return nothing(c);
    }
    const press = obj(obj(update)?.["callback_query"]);
    if (press !== undefined) {
      const presser = obj(press["from"]);
      const queryId = press["id"];
      const button = parseTelegramCallbackData(press["data"]);
      // Not one of our buttons, or not a person: not answered.
      if (
        presser === undefined ||
        presser["is_bot"] === true ||
        !accountId(presser["id"]) ||
        typeof queryId !== "string" ||
        queryId === "" ||
        queryId.length > 64 ||
        button === null
      )
        return nothing(c);
      const whose = await resolveChatPress(deps.db, {
        promptId: button.promptId,
        provider: "telegram",
        externalId: String(presser["id"]),
      });
      if (whose === null) return answer(c, queryId, "not_allowed");
      const decided = await withOrg(deps.db, whose.orgId, (tx) =>
        decideByChatPress(tx, {
          promptId: button.promptId,
          userId: whose.userId,
          decision: button.decision,
          channel: "telegram",
          now: (deps.now ?? (() => new Date()))(),
        }),
      );
      return answer(c, queryId, pressResult(decided.outcome, decided.first));
    }
    const message = obj(obj(update)?.["message"]);
    const from = obj(message?.["from"]);
    const chatObj = obj(message?.["chat"]);
    const text = message?.["text"];
    if (message === undefined || from === undefined || chatObj === undefined) return nothing(c);
    if (typeof text !== "string") return nothing(c);
    const fromId = from["id"];
    const chatId = chatObj["id"];
    // A private chat with the sending account itself, never a group, a channel or a bot.
    if (
      chatObj["type"] !== "private" ||
      from["is_bot"] === true ||
      typeof fromId !== "number" ||
      !Number.isSafeInteger(fromId) ||
      chatId !== fromId
    )
      return nothing(c);
    const start = START.exec(text.trim());
    if (start === null) return nothing(c);
    const typed = start[1];
    if (typed === undefined) return reply(c, fromId, TELEGRAM_TEXT.howTo);
    if (typed.length > MAX_CODE) return reply(c, fromId, TELEGRAM_TEXT.invalid);
    const code = normalizeChatLinkCode(typed);
    const outcome = await redeemChatLinkCode(deps.db, {
      provider: "telegram",
      externalId: String(fromId),
      destination: String(fromId),
      destinationLabel: telegramLabel(from),
      codeHmac: chatCodeHmac(chat.codeKey, code),
    });
    // Past the guessing limits the bot says nothing at all (§2 step 3).
    if (outcome === "throttled") return nothing(c);
    return reply(c, fromId, outcome === "pending" ? TELEGRAM_TEXT.pending : TELEGRAM_TEXT.invalid);
  };
}
