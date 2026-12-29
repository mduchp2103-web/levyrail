// The Telegram call of the chat sender (f2 spec §5, §6): what it sends, and what it reports for
// each way the call can end. No network: `fetch` is a function of the test.
import { classifyDelivery, type TelegramMessage } from "@levyrail/notify";
import { expect, it } from "vitest";
import { telegramSender } from "../src/index.js";

const TOKEN = "123456:AAtest-token_never-logged";
const MESSAGE: TelegramMessage = {
  text: "<b>Approve?</b>",
  parse_mode: "HTML",
  link_preview_options: { is_disabled: true },
  reply_markup: { inline_keyboard: [[{ text: "Open in dashboard", url: "https://a.test/x" }]] },
};
type Call = { url: string; init: RequestInit };
const answering = (status: number, body: string, calls: Call[] = []): typeof fetch =>
  ((url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(new Response(body, { status }));
  }) as unknown as typeof fetch;
const failing =
  (e: Error): typeof fetch =>
  () =>
    Promise.reject(e);
const caused = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: { code } });

it("posts sendMessage to the bot with the chat id, no redirect, and reads the message id", async () => {
  const calls: Call[] = [];
  const send = telegramSender(TOKEN, {
    fetch: answering(200, JSON.stringify({ ok: true, result: { message_id: 42 } }), calls),
  });
  const attempt = await send("7001", MESSAGE);
  expect(classifyDelivery(attempt)).toEqual({ result: "sent", reason: "ok", messageRef: "42" });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
  expect(calls[0]?.init).toMatchObject({ method: "POST", redirect: "error" });
  expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
  expect(JSON.parse(calls[0]?.init.body as string)).toEqual({ chat_id: "7001", ...MESSAGE });
});

it("a 429 carries Telegram's retry_after; a refusal is a refusal", async () => {
  const limited = await telegramSender(TOKEN, {
    fetch: answering(429, JSON.stringify({ ok: false, parameters: { retry_after: 17 } })),
  })("7001", MESSAGE);
  expect(classifyDelivery(limited)).toEqual({
    result: "retry",
    reason: "rate_limited",
    retryAfterSeconds: 17,
  });
  const refused = await telegramSender(TOKEN, {
    fetch: answering(403, JSON.stringify({ ok: false, description: "bot was blocked" })),
  })("7001", MESSAGE);
  expect(classifyDelivery(refused)).toEqual({ result: "failed", reason: "refused" });
});

it("an answer that is not JSON, or too long to be Telegram's, proves nothing", async () => {
  for (const body of ["<html>bad gateway</html>", `{"ok":true,"pad":"${"x".repeat(70_000)}"}`]) {
    const a = await telegramSender(TOKEN, { fetch: answering(200, body) })("7001", MESSAGE);
    expect(a).toMatchObject({ outcome: "response", status: 200, body: null });
    expect(classifyDelivery(a).result).toBe("unknown");
  }
});

it("only an error that proves no connection was made may be retried", async () => {
  for (const code of ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]) {
    const a = await telegramSender(TOKEN, { fetch: failing(caused(code)) })("7001", MESSAGE);
    expect(a).toEqual({ provider: "telegram", outcome: "network_error", stage: "connect" });
  }
  const later = [
    caused("ECONNRESET"),
    caused("UND_ERR_SOCKET"),
    caused("UND_ERR_HEADERS_TIMEOUT"),
    new DOMException("The operation timed out", "TimeoutError"),
    new TypeError("fetch failed"),
  ];
  for (const e of later) {
    const a = await telegramSender(TOKEN, { fetch: failing(e) })("7001", MESSAGE);
    expect(a).toEqual({ provider: "telegram", outcome: "network_error", stage: "after_connect" });
    expect(classifyDelivery(a).result).toBe("unknown");
  }
});

it("a body that is cut after the status line is unknown, and the token is in no result", async () => {
  const cut = (() =>
    Promise.resolve({
      status: 200,
      text: () => Promise.reject(new Error(`terminated ${TOKEN}`)),
    })) as unknown as typeof fetch;
  const a = await telegramSender(TOKEN, { fetch: cut })("7001", MESSAGE);
  expect(a).toEqual({ provider: "telegram", outcome: "network_error", stage: "after_connect" });
  expect(JSON.stringify(a)).not.toContain(TOKEN);
});

it("gives up after its time limit and calls that unknown", async () => {
  const hang = ((_: string, init: RequestInit) =>
    new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => {
        reject(init.signal?.reason as Error);
      });
    })) as unknown as typeof fetch;
  const a = await telegramSender(TOKEN, { fetch: hang, timeoutMs: 30 })("7001", MESSAGE);
  expect(a).toEqual({ provider: "telegram", outcome: "network_error", stage: "after_connect" });
});

it("an answer that does not end is not read to the end, and proves nothing", async () => {
  let pulled = 0;
  const endless = new ReadableStream<Uint8Array>({
    pull(c) {
      pulled += 16_384;
      if (pulled > 8 * 1024 * 1024) c.error(new Error("the whole body was read"));
      else c.enqueue(new Uint8Array(16_384).fill(0x20));
    },
  });
  const send = telegramSender(TOKEN, {
    fetch: (() => Promise.resolve(new Response(endless))) as unknown as typeof fetch,
  });
  const attempt = await send("7001", MESSAGE);
  expect(attempt).toMatchObject({ outcome: "response", status: 200, body: null });
  expect(classifyDelivery(attempt).result).toBe("unknown");
  expect(pulled).toBeLessThan(200_000);
});
