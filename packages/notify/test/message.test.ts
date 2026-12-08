import { describe, expect, it } from "vitest";
import {
  buildApprovalMessage,
  cleanText,
  formatMicros,
  parseSlackAction,
  parseTelegramCallbackData,
  renderSlack,
  renderTelegram,
  telegramCallbackData,
  type ApprovalMessageInput,
} from "../src/index.js";

const ID = "0b9f6c4e-5d2a-4a6e-9c1f-2f6c7a8b9d10";
const base = (over: Partial<ApprovalMessageInput>): ApprovalMessageInput => ({
  promptId: ID,
  actionType: "stripe.refund",
  agentName: "support-bot",
  estimate: { amount_micros: "0", currency: "USD" },
  expiresAt: "2026-12-06T10:00:00.000Z",
  summary: "customer asked for a refund",
  payload: {
    payment_intent: "pi_3Abc",
    amount: { amount_micros: "50000000", currency: "USD" },
    reason: "requested_by_customer",
  },
  dashboardUrl: "https://app.levyrail.example/actions/1",
  ...over,
});
const values = (m: ReturnType<typeof buildApprovalMessage>): string[] =>
  m.fields.map((f) => f.value);

describe("formatMicros", () => {
  it("is exact and never rounds", () => {
    expect(formatMicros("50000000", "USD")).toBe("50.00 USD");
    expect(formatMicros("1", "EUR")).toBe("0.000001 EUR");
    expect(formatMicros("1234500000", "EUR")).toBe("1234.50 EUR");
    expect(formatMicros("9007199254740993000000", "USD")).toBe("9007199254740993.00 USD");
  });
  it("refuses what is not an integer string and a currency code", () => {
    for (const bad of ["", "-1", "1.5", "01", 5, null, undefined, "1e6"])
      expect(formatMicros(bad, "USD")).toBeNull();
    for (const bad of ["usd", "US", "USDX", 1, undefined])
      expect(formatMicros("1", bad)).toBeNull();
  });
});

describe("the type table (spec §3)", () => {
  it("stripe.refund shows the decisive fields in full, with buttons", () => {
    const m = buildApprovalMessage(base({}));
    expect(m.buttons).toBe(true);
    expect(values(m)).toEqual(
      expect.arrayContaining(["pi_3Abc", "50.00 USD", "requested_by_customer", "support-bot"]),
    );
  });
  it("stripe.refund shows account when given and a charge instead of a payment intent", () => {
    const m = buildApprovalMessage(
      base({
        payload: {
          charge: "ch_1",
          amount: { amount_micros: "1000000", currency: "EUR" },
          reason: "duplicate",
          account: "acct_9",
        },
      }),
    );
    expect(m.buttons).toBe(true);
    expect(m.fields.map((f) => f.label)).toEqual(expect.arrayContaining(["Charge", "Account"]));
  });
  it("shopify.refund_order never shows the free-text reason", () => {
    const m = buildApprovalMessage(
      base({
        actionType: "shopify.refund_order",
        payload: {
          shop: "acme.myshopify.com",
          order_id: "450789469",
          amount: { amount_micros: "12340000", currency: "EUR" },
          reason: "SECRET-CUSTOMER-NOTE",
        },
      }),
    );
    expect(m.buttons).toBe(true);
    expect(JSON.stringify(m)).not.toContain("SECRET-CUSTOMER-NOTE");
    expect(values(m)).toEqual(expect.arrayContaining(["acme.myshopify.com", "12.34 EUR"]));
  });
  it("http.request shows method, the whole url and the first 8 hex of the bound body", () => {
    const m = buildApprovalMessage(
      base({
        actionType: "http.request",
        payload: {
          method: "POST",
          url: "https://api.example.com/v1/things",
          summary: "x",
          body_sha256: "ab".repeat(32),
        },
      }),
    );
    expect(m.buttons).toBe(true);
    expect(values(m)).toEqual(
      expect.arrayContaining(["POST", "https://api.example.com/v1/things", "yes (abababab…)"]),
    );
    expect(JSON.stringify(m)).not.toContain("ab".repeat(32));
  });
  it.each(["notion.update_page", "slack.post_message", "gmail.send_message", "anything.else"])(
    "%s gets no buttons and none of its payload",
    (actionType) => {
      const m = buildApprovalMessage(
        base({ actionType, payload: { text: "PERSONAL-DATA", to: "a@b.example" } }),
      );
      expect(m.buttons).toBe(false);
      expect(JSON.stringify(m)).not.toMatch(/PERSONAL-DATA|a@b\.example/);
      expect(
        renderTelegram(m)
          .reply_markup.inline_keyboard.flat()
          .map((b) => b.text),
      ).toEqual(["Open in dashboard"]);
    },
  );
  it("a type of the table whose decisive field is missing or odd gets no buttons (never half shown)", () => {
    const bad: [string, Record<string, unknown>][] = [
      [
        "stripe.refund",
        {
          payment_intent: "pi_1",
          amount: { amount_micros: "1", currency: "usd" },
          reason: "duplicate",
        },
      ],
      [
        "stripe.refund",
        {
          payment_intent: "pi_1",
          charge: "ch_1",
          amount: { amount_micros: "1000000", currency: "USD" },
          reason: "duplicate",
        },
      ],
      [
        "stripe.refund",
        {
          payment_intent: "pi_1",
          amount: { amount_micros: "1000000", currency: "USD" },
          reason: "because",
        },
      ],
      [
        "stripe.refund",
        {
          payment_intent: "pi_1",
          amount: { amount_micros: "1000000", currency: "USD" },
          reason: "duplicate",
          account: "a b",
        },
      ],
      [
        "shopify.refund_order",
        {
          shop: "evil.example",
          order_id: "1",
          amount: { amount_micros: "1000000", currency: "USD" },
        },
      ],
      ["http.request", { method: "TRACE", url: "https://a.example/x" }],
      ["http.request", { method: "GET", url: "http://a.example/x" }],
      ["http.request", { method: "GET", url: "https://a.example/x?token=1" }],
      ["http.request", { method: "GET", url: "https://a.example/x#f" }],
      ["http.request", { method: "GET", url: "https://a.example/`x" }],
      ["http.request", { method: "GET", url: "https://a.example/x", body_sha256: "zz" }],
      ["http.request", { method: "GET", url: `https://a.example/${"a".repeat(2100)}` }],
    ];
    for (const [actionType, payload] of bad) {
      const m = buildApprovalMessage(base({ actionType, payload }));
      expect(m.buttons, JSON.stringify(payload)).toBe(false);
      expect(m.fields.map((f) => f.label)).toEqual(["Action", "Agent", "Estimate", "Expires"]);
    }
  });
  it("a message with buttons says the chat limit checks the declared estimate only (D1)", () => {
    expect(values(buildApprovalMessage(base({})))).toContain("checks the declared estimate only");
    expect(values(buildApprovalMessage(base({ actionType: "notion.update_page" })))).not.toContain(
      "checks the declared estimate only",
    );
  });
  it("an ended message has no buttons and says how it ended", () => {
    const m = buildApprovalMessage(base({ ended: "invalidated" }));
    expect(m.buttons).toBe(false);
    expect(renderTelegram(m).reply_markup.inline_keyboard).toEqual([]);
    expect(JSON.stringify(renderSlack(m).blocks)).not.toContain('"actions"');
    expect(renderTelegram(m).text).toContain("nothing was approved");
  });
  it("an estimate that cannot be formatted is not shown as 0", () => {
    const m = buildApprovalMessage(base({ estimate: { amount_micros: "x", currency: "USD" } }));
    expect(values(m)).toContain("unavailable");
  });
  it("refuses a prompt id or dashboard link that is not what a row and a link look like", () => {
    expect(() => buildApprovalMessage(base({ promptId: "p1" }))).toThrow(RangeError);
    expect(() => buildApprovalMessage(base({ dashboardUrl: "http://x.example" }))).toThrow(
      RangeError,
    );
  });
  it("an unknown type name is not echoed", () => {
    const m = buildApprovalMessage(base({ actionType: "<b>bad</b>" }));
    expect(values(m)).toContain("(unknown type)");
  });
});

describe("what the agent wrote cannot act (the summary and the name)", () => {
  const hostile =
    "<!channel> <@U123> <https://evil.example|click> `code` &amp; <b>x</b>‮\u0000\n\nmore";
  it("Telegram: escaped, marked, one line, previews off", () => {
    const t = renderTelegram(
      buildApprovalMessage(base({ summary: hostile, agentName: "<i>a</i>" })),
    );
    expect(t.parse_mode).toBe("HTML");
    expect(t.link_preview_options).toEqual({ is_disabled: true });
    expect(t.text).toContain("The agent's own words: <code>&lt;!channel&gt;");
    expect(t.text).not.toMatch(/<b>x<\/b>|<i>a<\/i>|‮/);
    expect(t.text.includes(String.fromCharCode(0))).toBe(false);
    expect(t.text).toContain("&lt;i&gt;a&lt;/i&gt;");
  });
  it("Slack: `<` is escaped so no mention or link survives; previews off", () => {
    const s = renderSlack(buildApprovalMessage(base({ summary: hostile })));
    const all = JSON.stringify(s.blocks);
    expect(all).toContain("&lt;!channel&gt;");
    expect(all).not.toMatch(/<!channel>|<@U123>|<https:/);
    expect(s.unfurl_links).toBe(false);
    expect(s.unfurl_media).toBe(false);
  });
  // Telegram and Slack make a link of a bare URL, a domain or an address, and Slack reads * _ ~
  // as formatting: what the agent wrote (its name and its summary) is shown only as code.
  const bare = "see https://evil.example/x evil.example a@evil.example @someone *bold* _it_ ~s~";
  it("Telegram: the agent's words (summary and name) are in code, never plain text", () => {
    const t = renderTelegram(buildApprovalMessage(base({ summary: bare, agentName: bare })));
    expect(t.text).toContain(`Agent: <code>${bare}</code>`);
    expect(t.text).toContain(`The agent's own words: <code>${bare}</code>`);
    expect(t.text.replaceAll(`<code>${bare}</code>`, "")).not.toContain("evil.example");
  });
  it("Slack: the agent's words (summary and name) are in code, never plain text", () => {
    const s = renderSlack(buildApprovalMessage(base({ summary: bare, agentName: bare })));
    const all = JSON.stringify(s.blocks);
    expect(all).toContain(`*Agent:* \`${bare}\``);
    expect(all).toContain(`> \`${bare}\``);
    expect(all.replaceAll(`\`${bare}\``, "")).not.toContain("evil.example");
  });
  it("is cut at 300 characters", () => {
    const m = buildApprovalMessage(base({ summary: "é".repeat(1000) }));
    expect(Array.from(m.summary ?? "").length).toBe(300);
    expect(m.summary?.endsWith("…")).toBe(true);
    expect(cleanText("   ", 10)).toBe("");
    expect(buildApprovalMessage(base({ summary: "  " })).summary).toBeNull();
  });
});

describe("the buttons", () => {
  it("carry only the opaque prompt id, within Telegram's 64 bytes", () => {
    const t = renderTelegram(buildApprovalMessage(base({})));
    const [row1, row2] = t.reply_markup.inline_keyboard;
    for (const b of row1 ?? []) {
      expect(Buffer.byteLength(b.callback_data ?? "")).toBeLessThanOrEqual(64);
      expect(b.callback_data).toContain(ID);
      expect(b.callback_data).not.toMatch(/pi_3Abc|snapshot|hash/);
    }
    expect(row2).toEqual([
      { text: "Open in dashboard", url: "https://app.levyrail.example/actions/1" },
    ]);
  });
  it("Slack: approve and reject carry the prompt id in value", () => {
    const s = renderSlack(buildApprovalMessage(base({})));
    const actions = s.blocks.find((b) => b.type === "actions");
    const els = actions?.["elements"] as { action_id: string; value?: string }[];
    expect(els.map((e) => e.action_id)).toEqual(["lr_approve", "lr_reject", "lr_open"]);
    expect(els.slice(0, 2).every((e) => e.value === ID)).toBe(true);
  });
  it("round trip, and everything else is refused", () => {
    expect(parseTelegramCallbackData(telegramCallbackData("approve", ID))).toEqual({
      decision: "approve",
      promptId: ID,
    });
    expect(parseTelegramCallbackData(telegramCallbackData("reject", ID))?.decision).toBe("reject");
    for (const bad of [
      undefined,
      1,
      "",
      "lr:x:" + ID,
      "lr:a:" + ID.toUpperCase(),
      "lr:a:" + ID + "0",
      "approve",
    ])
      expect(parseTelegramCallbackData(bad)).toBeNull();
    expect(parseSlackAction("lr_approve", ID)).toEqual({ decision: "approve", promptId: ID });
    expect(parseSlackAction("lr_reject", ID)?.decision).toBe("reject");
    expect(parseSlackAction("lr_open", ID)).toBeNull();
    expect(parseSlackAction("lr_approve", "nope")).toBeNull();
    expect(parseSlackAction("lr_approve", 5)).toBeNull();
  });
});

// ADR-013 §2.2, review of #902 (C4, point 1): "shown in full" is also "shown as it really is". A
// URL goes out in printable ASCII only, so an IDN host must already be punycode and nothing can
// reorder, hide or break what a person reads; anything else gets no buttons.
describe("a decisive field is shown as it really is (ADR-013 §2.2)", () => {
  const url = (u: string) =>
    buildApprovalMessage(base({ actionType: "http.request", payload: { method: "GET", url: u } }));

  it("a host in punycode keeps its buttons", () => {
    expect(url("https://xn--pypal-4ve.example/x").buttons).toBe(true);
  });

  it("a host or path that is not ASCII, or holds a bidi, format or control character, does not", () => {
    for (const u of [
      "https://pаypal.example/x", // Cyrillic a in the host
      "https://a.example/café",
      "https://a.example/‮gpj.exe", // right-to-left override
      "https://a.example/⁦x⁩", // isolates
      "https://a.​example/x", // zero width space
      "https://a.example/‏x", // right-to-left mark
      "https://a.example/\u0085x", // a C1 control
      "https://a.example/\u007Fx", // DEL
    ]) {
      const m = url(u);
      expect(m.buttons, JSON.stringify(u)).toBe(false);
      expect(m.fields.map((f) => f.label)).toEqual(["Action", "Agent", "Estimate", "Expires"]);
    }
  });
});
