import { describe, expect, it } from "vitest";
import {
  type AnomalyNoticeInput,
  type KillSwitchNoticeInput,
  buildAnomalyNotice,
  buildKillSwitchNotice,
  renderNoticeTelegram,
} from "../src/index.js";

// F2-c3 (docs/debut/f2-chat-approval-spec.md §5; f4-anomaly-kill-switch-spec §2, §4): "an alert
// carries the rule, the figures (formatted by packages/money) and a link, never a payload".
const URL_ = "https://app.levyrail.test/usage";
const anomaly = (over: Partial<AnomalyNoticeInput> = {}): AnomalyNoticeInput => ({
  rule: "spend_rate",
  observed: 62,
  threshold: 50,
  windowStart: "2026-12-10T09:00:00.000Z",
  windowEnd: "2026-12-10T10:00:00.000Z",
  observedMicros: "620000001",
  limitMicros: "1000000000",
  currency: "USD",
  switchScope: "org",
  dashboardUrl: URL_,
  ...over,
});
const sw = (over: Partial<KillSwitchNoticeInput> = {}): KillSwitchNoticeInput => ({
  scope: "api_key",
  actorKind: "system",
  occurredAt: "2026-12-10T10:04:05.000Z",
  dashboardUrl: URL_,
  ...over,
});
const values = (n: { fields: { label: string; value: string }[] }) =>
  Object.fromEntries(n.fields.map((f) => [f.label, f.value]));

describe("buildAnomalyNotice", () => {
  it("spend_rate: the exact amounts by packages/money (no rounding), the share, the window and the switch", () => {
    const n = buildAnomalyNotice(anomaly());
    expect(n.title).toBe("Anomaly: spend rate");
    expect(values(n)).toEqual({
      "Held or spent in the window": "620.000001 USD",
      "Monthly limit of the budget": "1000.00 USD",
      "Share of the limit": "62% (threshold 50%)",
      Window: "2026-12-10 09:00 UTC to 2026-12-10 10:00 UTC",
      "Kill switch": "turned on for the whole org",
    });
    expect(n.link).toEqual({ text: "Open usage and kill switch", url: URL_ });
  });

  it("an amount beyond a double's precision is shown exactly", () => {
    const n = buildAnomalyNotice(anomaly({ observedMicros: "9007199254740993123456" }));
    expect(values(n)["Held or spent in the window"]).toBe("9007199254740993.123456 USD");
  });

  it("the count rules name their figures; an alert that turned nothing on says so", () => {
    const fb = buildAnomalyNotice(
      anomaly({
        rule: "failure_burst",
        observed: 7,
        threshold: 5,
        observedMicros: null,
        limitMicros: null,
        currency: null,
        switchScope: "api_key",
      }),
    );
    expect(values(fb)).toMatchObject({
      "Actions of one API key that ended FAILED or UNKNOWN": "7 (threshold 5)",
      "Kill switch": "turned on for one API key",
    });
    const ov = buildAnomalyNotice(anomaly({ rule: "overage", observed: 1, switchScope: null }));
    expect(values(ov)).toMatchObject({
      "Operations metered above their hold": "1",
      "Kill switch": "not turned on by this alert",
    });
    const x = buildAnomalyNotice(anomaly({ rule: "x402_report_mismatch", switchScope: null }));
    expect(x.title).toBe("Anomaly: x402 report does not match");
  });

  it("refuses what the database never gives", () => {
    for (const over of [
      { rule: "<b>x</b>" },
      { rule: "constructor" },
      { observed: -1 },
      { observed: 1.5 },
      { threshold: 0 },
      { observed: Number.NaN },
      { windowStart: "yesterday" },
      { windowEnd: "2026-02-30T10:00:00.000Z" },
      { observedMicros: "1.5" },
      { observedMicros: "-1" },
      { observedMicros: null },
      { currency: "usd" },
      { switchScope: "global" },
      { dashboardUrl: "http://app.levyrail.test/usage" },
      { dashboardUrl: "https://app@evil.example/usage" },
      { dashboardUrl: 'https://app.levyrail.test/"><b>' },
    ] as Partial<AnomalyNoticeInput>[])
      expect(() => buildAnomalyNotice(anomaly(over)), JSON.stringify(over)).toThrow(RangeError);
  });
});

describe("buildKillSwitchNotice", () => {
  it("names the scope, who set it by kind and when; never a person or a reason", () => {
    expect(values(buildKillSwitchNotice(sw()))).toEqual({
      Scope: "one API key",
      "Turned on by": "an anomaly rule, automatically",
      At: "2026-12-10 10:04 UTC",
    });
    expect(values(buildKillSwitchNotice(sw({ scope: "org", actorKind: "user" })))).toMatchObject({
      Scope: "the whole org",
      "Turned on by": "a person of the org",
    });
  });

  it("refuses a global or operator switch, a bad time or link", () => {
    for (const over of [
      { scope: "global" },
      { actorKind: "operator" },
      { actorKind: "toString" },
      { occurredAt: "2026-12-10 10:04" },
      { dashboardUrl: "javascript:alert(1)" },
    ] as Partial<KillSwitchNoticeInput>[])
      expect(() => buildKillSwitchNotice(sw(over)), JSON.stringify(over)).toThrow(RangeError);
  });
});

describe("renderNoticeTelegram", () => {
  it("HTML with every value in code, previews off, one link button, no callback data", () => {
    const t = renderNoticeTelegram(buildAnomalyNotice(anomaly()));
    expect(t.parse_mode).toBe("HTML");
    expect(t.link_preview_options).toEqual({ is_disabled: true });
    expect(t.text.split("\n")[0]).toBe("<b>Anomaly: spend rate</b>");
    expect(t.text).toContain("Held or spent in the window: <code>620.000001 USD</code>");
    expect(t.reply_markup.inline_keyboard).toEqual([
      [{ text: "Open usage and kill switch", url: URL_ }],
    ]);
    expect(JSON.stringify(t)).not.toContain("callback_data");
  });

  it("escapes whatever reaches it", () => {
    const t = renderNoticeTelegram({
      title: "a<b>&",
      fields: [{ label: "<i>", value: "</code><a href='x'>&amp;" }],
      footer: "<script>",
      link: { text: "x", url: URL_ },
    });
    expect(t.text).toBe(
      "<b>a&lt;b&gt;&amp;</b>\n&lt;i&gt;: <code>&lt;/code&gt;&lt;a href='x'&gt;&amp;amp;</code>\n\n&lt;script&gt;",
    );
  });

  it("carries only what it was given: no field holds anything but the figures", () => {
    const t = renderNoticeTelegram(buildKillSwitchNotice(sw()));
    expect(t.text).toBe(
      [
        "<b>Kill switch on</b>",
        "Scope: <code>one API key</code>",
        "Turned on by: <code>an anomaly rule, automatically</code>",
        "At: <code>2026-12-10 10:04 UTC</code>",
        "",
        "It stays on until a person of the org turns it off in the dashboard.",
      ].join("\n"),
    );
  });
});
