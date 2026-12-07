import { ENDED_TEXT, type ApprovalMessage, telegramCallbackData } from "./message.js";

const html = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export interface TelegramMessage {
  text: string;
  parse_mode: "HTML";
  link_preview_options: { is_disabled: true };
  reply_markup: { inline_keyboard: { text: string; callback_data?: string; url?: string }[][] };
}

/** The body of `sendMessage` (or `editMessageText` when `ended`): previews off, no mention syntax. */
export function renderTelegram(m: ApprovalMessage): TelegramMessage {
  const lines = [`<b>${html(m.title)}</b>`];
  for (const f of m.fields)
    lines.push(`${html(f.label)}: ${f.code ? `<code>${html(f.value)}</code>` : html(f.value)}`);
  // the agent's words go in a code span: Telegram makes a link of a bare URL, a domain, an address
  // or a @name anywhere else, and never inside code
  if (m.summary !== null) lines.push("", `The agent's own words: <code>${html(m.summary)}</code>`);
  if (m.ended !== null) lines.push("", html(ENDED_TEXT[m.ended]));
  else if (!m.buttons)
    lines.push("", "This action must be read in the dashboard: no buttons here.");
  const keyboard: TelegramMessage["reply_markup"]["inline_keyboard"] = [];
  if (m.ended === null) {
    if (m.buttons)
      keyboard.push([
        { text: "Approve", callback_data: telegramCallbackData("approve", m.promptId) },
        { text: "Reject", callback_data: telegramCallbackData("reject", m.promptId) },
      ]);
    keyboard.push([{ text: "Open in dashboard", url: m.dashboardUrl }]);
  }
  return {
    text: lines.join("\n"),
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: keyboard },
  };
}
