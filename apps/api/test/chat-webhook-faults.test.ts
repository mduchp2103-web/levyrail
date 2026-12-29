// The two chat webhooks (F13-18): what a database error leaves in the log, whom a label may name, and
// which account may link. No database: every call of the stand-in fails or is counted.
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";
import { telegramLabel } from "../src/routes/telegram-webhook.js";
import { PEPPER } from "./actions-harness.js";

const HOOK = "telegram-webhook-secret-0123456789";
const SIGN = "slack-signing-secret-0123456789abcdef";

/** As drizzle throws it: its own error outside, the driver's (with the SQLSTATE) as its cause. */
const wrapped = () =>
  new Error("Failed query: select 'ABCDE12345'", {
    cause: Object.assign(new Error("permission denied near 'ABCDE12345'"), { code: "42501" }),
  });

function setup() {
  const logged: unknown[][] = [];
  let calls = 0;
  const db = new Proxy(
    {},
    {
      get: () => () => {
        calls += 1;
        throw wrapped();
      },
    },
  );
  const app = createApp({
    db: db as never,
    apiKey: { pepper: PEPPER },
    chat: { codeKey: new Uint8Array(32).fill(5) },
    telegram: { webhookSecret: HOOK },
    slack: { signingSecret: SIGN },
    logger: { error: (...a: unknown[]) => logged.push(a) },
  });
  const telegram = (id: number, text: string) =>
    app.request("/internal/chat/telegram", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": HOOK },
      body: JSON.stringify({
        update_id: 1,
        message: {
          message_id: 1,
          from: { id, is_bot: false, first_name: "Ann" },
          chat: { id, type: "private" },
          text,
        },
      }),
    });
  return { app, logged, telegram, calls: () => calls };
}

describe("a database error behind the query builder's wrapper", () => {
  it("Telegram: logged with the database's code, and nothing of the update", async () => {
    const s = setup();
    expect((await s.telegram(5, "/start ABCDE12345")).status).toBe(200);
    expect(s.logged).toEqual([["telegram webhook: database error", "42501"]]);
  });

  it("Slack: the same", async () => {
    const s = setup();
    const raw = `payload=${encodeURIComponent(
      JSON.stringify({
        type: "block_actions",
        team: { id: "T0AAAAAAA" },
        user: { id: "U0AAAAAAA", team_id: "T0AAAAAAA" },
        actions: [{ action_id: "lr_approve", value: "2f1b7a52-6f0e-4c1c-9d3a-0a4c3a1c9b11" }],
      }),
    )}`;
    const at = String(Math.floor(Date.now() / 1000));
    const res = await s.app.request("/internal/chat/slack", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Slack-Request-Timestamp": at,
        "X-Slack-Signature": `v0=${createHmac("sha256", SIGN).update(`v0:${at}:${raw}`).digest("hex")}`,
      },
      body: raw,
    });
    expect(res.status).toBe(200);
    expect(s.logged).toEqual([["slack webhook: database error", "42501"]]);
  });
});

describe("a Telegram link", () => {
  it("only an account id links: a negative or zero id asks the database nothing", async () => {
    const s = setup();
    for (const id of [-5, 0]) {
      const res = await s.telegram(id, "/start ABCDE12345");
      expect([res.status, await res.text()]).toEqual([200, ""]);
    }
    expect(s.calls()).toBe(0);
    await s.telegram(5, "/start ABCDE12345");
    expect(s.calls()).toBeGreaterThan(0);
  });

  it("a first name never passes for a username", () => {
    expect(telegramLabel({ first_name: "@boss" })).toBe("boss");
    expect(telegramLabel({ first_name: "@ @\uFF20boss" })).toBe("boss");
    expect(telegramLabel({ first_name: "@" })).toBe("Telegram account");
    expect(telegramLabel({ first_name: "Ann @ Work" })).toBe("Ann @ Work");
    expect(telegramLabel({ username: "boss", first_name: "Ann" })).toBe("@boss");
  });

  it("the longest text a body may hold is judged at once", async () => {
    const s = setup();
    const from = performance.now();
    await s.telegram(5, `/start a${" ".repeat(60_000)}\nb`);
    expect(performance.now() - from).toBeLessThan(500);
    expect(s.calls()).toBe(0);
  });
});
