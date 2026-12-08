// The Telegram webhook, slice 1: linking (docs/debut/f2-chat-approval-spec.md §2 step 2, §4 step 1,
// §7). `POST /internal/chat/telegram` is called by Telegram, not by a customer: it is not in the
// public OpenAPI document or the SDKs, and it carries no credential. What it trusts, in order:
//
// 1. `X-Telegram-Bot-Api-Secret-Token`, compared in constant time with the webhook secret. A bad or
//    missing one is 401: nothing is read, written or logged.
// 2. The provider's own fields: the account is `message.from.id`, the destination the private
//    chat `message.chat.id`. Only `/start <code>` in a private chat with that same account links;
//    a group, a channel, a bot or any other message writes nothing.
//
// The code is redeemed by the database (`redeem_chat_link_code`, no org context: the code is the
// only thing that names the user), as an HMAC under the server's key; a wrong code is counted there
// and, past the limits, the bot answers nothing. The answer is always 200 so that Telegram never
// replays an update; the bot's reply rides in the webhook answer (Telegram's "method in the
// response"), so this route makes no outbound call and needs no bot token.
import { redeemChatLinkCode } from "@levyrail/db";
import { verifyTelegramSecret } from "@levyrail/notify";
import type { Context, Hono } from "hono";
import type { Env } from "../auth.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { readBounded } from "./actions.js";
import type { ChatRouteDeps } from "./chat.js";
import { chatCodeHmac } from "./chat-code.js";

export const TELEGRAM_WEBHOOK_PATH = "/internal/chat/telegram";
/** An update is a few KiB; anything larger is not one this route reads. */
const MAX_BODY = 64 * 1024;
/** A code is 10 characters; more than this is not worth a database call. */
const MAX_CODE = 64;
const MAX_LABEL = 64;
const START = /^\/start(?:@[A-Za-z0-9_]{1,64})?(?:\s+(\S+))?\s*$/;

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
    const raw = await readBounded(c.req.raw, MAX_BODY);
    if (raw === null) return nothing(c);
    let update: unknown;
    try {
      update = JSON.parse(raw);
    } catch {
      return nothing(c);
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
    const code = start[1]?.toUpperCase();
    if (code === undefined) return reply(c, fromId, TELEGRAM_TEXT.howTo);
    if (code.length > MAX_CODE) return reply(c, fromId, TELEGRAM_TEXT.invalid);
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
  });
}
