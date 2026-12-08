import { describe, expect, it } from "vitest";
import {
  buildMismatchAlert,
  renderAlertEmail,
  renderAlertSlack,
  renderAlertTelegram,
  type MismatchAlertInput,
} from "../src/index.js";

// LEV-021 (docs/debut/f8-verification-mismatch-spec.md §4): the alert "reported done, but the
// read-back does not see it". It names the action type, says when (that run: a later one may
// differ), lists the failed checks by name and links the PRIVATE receipt. No payload, no evidence.
const input = (over: Partial<MismatchAlertInput> = {}): MismatchAlertInput => ({
  actionType: "stripe.refund",
  claimedBy: "report",
  failedChecks: ["connector_read"],
  recordedAt: "2026-12-10T10:04:05.000Z",
  receiptUrl: "https://app.levyrail.com/actions/01900000-0000-7000-8000-0000000000aa",
  ...over,
});

describe("buildMismatchAlert", () => {
  it("says what, who claimed it, when, which checks failed, and links the receipt", () => {
    const a = buildMismatchAlert(input());
    expect(a.title).toBe("Reported done, but the read-back does not see it");
    expect(a.lines).toEqual([
      "Action: stripe.refund",
      "Reported done by: the agent's result report",
      "Read back at: 2026-12-10 10:04 UTC",
      "Failed checks: connector_read",
    ]);
    expect(a.receiptUrl).toBe(input().receiptUrl);
  });

  it("names Levyrail's own executor for a dispatch, and lists several checks in order", () => {
    const a = buildMismatchAlert(
      input({
        actionType: "cms.publish_post",
        claimedBy: "dispatch",
        failedChecks: ["rest_readback", "public_url"],
      }),
    );
    expect(a.lines).toContain("Reported done by: Levyrail's executor");
    expect(a.lines).toContain("Failed checks: rest_readback, public_url");
  });

  it("does not echo a type name that is not one", () => {
    expect(buildMismatchAlert(input({ actionType: "<b>x</b>" })).lines[0]).toBe(
      "Action: (unknown type)",
    );
  });

  it("refuses what the database never gives: no check, a bad check name, a bad time or link", () => {
    for (const over of [
      { failedChecks: [] },
      { failedChecks: ["Connector Read"] },
      { failedChecks: Array.from({ length: 9 }, (_, i) => `c${String(i)}`) },
      { recordedAt: "yesterday" },
      { receiptUrl: "http://app.levyrail.com/actions/1" },
      { receiptUrl: "https://app.levyrail.com/actions/1 x" },
    ] as Partial<MismatchAlertInput>[])
      expect(() => buildMismatchAlert(input(over)), JSON.stringify(over)).toThrow(RangeError);
  });
});

describe("the renderers", () => {
  const a = buildMismatchAlert(input());

  it("Telegram: HTML, previews off, one button to the receipt, no callback data", () => {
    const t = renderAlertTelegram(a);
    expect(t.parse_mode).toBe("HTML");
    expect(t.link_preview_options).toEqual({ is_disabled: true });
    expect(t.text).toContain("<b>Reported done, but the read-back does not see it</b>");
    expect(t.text).toContain("<code>connector_read</code>");
    expect(t.reply_markup.inline_keyboard).toEqual([
      [{ text: "Open the receipt", url: input().receiptUrl }],
    ]);
  });

  it("Slack: unfurls off, one link button, the text says what it is", () => {
    const s = renderAlertSlack(a);
    expect(s.unfurl_links).toBe(false);
    expect(s.unfurl_media).toBe(false);
    expect(s.text).toBe("Levyrail: reported done, but the read-back does not see it");
    const actions = s.blocks.find((b) => b.type === "actions") as { elements: { url?: string }[] };
    expect(actions.elements.map((e) => e.url)).toEqual([input().receiptUrl]);
  });

  it("e-mail: a plain-text body with the same lines and the link", () => {
    const e = renderAlertEmail(a);
    expect(e.subject).toBe("Levyrail: reported done, but the read-back does not see it");
    for (const line of a.lines) expect(e.text).toContain(line);
    expect(e.text).toContain(input().receiptUrl);
    expect(e.text).toContain("signed-in person of the org");
  });
});
