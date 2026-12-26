// F12-1 (ADR-006 A1 §7.2 item 4): the approval message of an http.request shows the declared check,
// and says when the check cannot verify the action. A check that cannot be shown whole gives no
// buttons. A payload with no check reads as before.
import { describe, expect, it } from "vitest";
import { buildApprovalMessage, renderSlack, renderTelegram } from "../src/index.js";

const ID = "0b9f6c4e-5d2a-4a6e-9c1f-2f6c7a8b9d10";
const SHA = "cd".repeat(32);
const msg = (payload: Record<string, unknown>) =>
  buildApprovalMessage({
    promptId: ID,
    actionType: "http.request",
    agentName: "site-bot",
    estimate: { amount_micros: "0", currency: "USD" },
    expiresAt: "2026-12-26T10:00:00.000Z",
    summary: null,
    payload: { method: "POST", url: "https://api.example.com/v1/things", ...payload },
    dashboardUrl: "https://app.levyrail.example/actions/1",
  });
const check = (over: Record<string, unknown> = {}, expect_: Record<string, unknown> = {}) => ({
  verification: {
    check: "http_check",
    url: "https://api.example.com/v1/things/7",
    expect: { status: 200, body_contains: "order 7 shipped", ...expect_ },
    ...over,
  },
});
const field = (m: ReturnType<typeof msg>, label: string) =>
  m.fields.find((f) => f.label === label)?.value;

describe("the declared check is shown to the approver", () => {
  it("shows the check URL and every expectation, and no verdict line when the check is on the target", () => {
    const m = msg(check({}, { body_sha256: SHA }));
    expect(m.buttons).toBe(true);
    expect(field(m, "Check URL")).toBe("https://api.example.com/v1/things/7");
    expect(field(m, "Check expects")).toBe(
      `status 200; body contains "order 7 shipped"; body sha256 ${SHA}`,
    );
    expect(field(m, "About this check")).toBeUndefined();
  });

  it("a status alone is shown, and said to verify nothing", () => {
    const m = msg(check({}, { body_contains: undefined }));
    expect(m.buttons).toBe(true);
    expect(field(m, "Check expects")).toBe("status 200");
    expect(field(m, "About this check")).toBe(
      "This check cannot verify the action: it compares no content.",
    );
  });

  it("a check on another host is shown, and said to verify nothing", () => {
    for (const url of [
      "https://static.example.net/index.html",
      "https://www.api.example.com/v1/things/7",
    ]) {
      const m = msg(check({ url }));
      expect(m.buttons).toBe(true);
      expect(field(m, "Check URL")).toBe(url);
      expect(field(m, "About this check")).toBe(
        "This check cannot verify the action: it does not read the action's own host.",
      );
    }
  });

  it("a check with a body hash and no text is eligible: nothing to say against it", () => {
    const m = msg(check({}, { body_contains: undefined, body_sha256: SHA }));
    expect(m.buttons).toBe(true);
    expect(field(m, "Check expects")).toBe(`status 200; body sha256 ${SHA}`);
    expect(field(m, "About this check")).toBeUndefined();
  });

  it("the longest message that still has buttons fits Slack's 3000 and Telegram's 4096 characters", () => {
    const pad = (n: number) => "a".repeat(n);
    // action URL + check URL + body text = 2400: the limit; one more and there are no buttons
    const actionUrl = `https://api.example.com/${pad(2040 - 24)}`;
    const checkUrl = `https://api.example.com/${pad(2400 - actionUrl.length - 256 - 24)}`;
    const longest = (extra: number) =>
      msg({
        url: actionUrl,
        ...check(
          { url: checkUrl + pad(extra) },
          { body_contains: "b".repeat(256), body_sha256: SHA },
        ),
      });
    const ok = longest(0);
    expect(ok.buttons).toBe(true);
    const slack = renderSlack(ok) as { blocks: { text?: { text: string } }[] };
    const section = slack.blocks.map((b) => b.text?.text ?? "").join("\n");
    expect(section.length).toBeGreaterThan(2400);
    expect(section.length).toBeLessThan(3000);
    expect(JSON.stringify(renderTelegram(ok)).length).toBeLessThan(4096);
    expect(longest(1).buttons).toBe(false);
  });

  it("one trailing dot does not make a second host (A1 §7.2 item 1), two do", () => {
    const m = msg({
      url: "https://shop.example.com./o",
      ...check({ url: "https://shop.example.com/o/1" }),
    });
    expect(m.buttons).toBe(true);
    expect(field(m, "About this check")).toBeUndefined();
    const n = msg({
      url: "https://shop.example.com/o",
      ...check({ url: "https://shop.example.com./o/1" }),
    });
    expect(field(n, "About this check")).toBeUndefined();
    const two = msg({
      url: "https://shop.example.com../o",
      ...check({ url: "https://shop.example.com/o/1" }),
    });
    expect(field(two, "About this check")).toContain("own host");
  });

  it("an & counts as the 5 characters the renderers write, so Slack never gets a section over 3000", () => {
    const amp = (n: number) => "&".repeat(n);
    const sections = (m: ReturnType<typeof msg>) =>
      (renderSlack(m) as { blocks: { text?: { text: string } }[] }).blocks.map(
        (b) => b.text?.text ?? "",
      );
    // 1900-character action URL, short check URL, 256 ampersands in the text: 7 * 4 more than raw
    const m = msg({
      url: `https://api.example.com/${"a".repeat(1900)}`,
      ...check({ url: "https://api.example.com/c" }, { body_contains: amp(256) }),
    });
    expect(m.buttons).toBe(false);
    // the same lengths without ampersands keep their buttons
    const plain = msg({
      url: `https://api.example.com/${"a".repeat(1900)}`,
      ...check({ url: "https://api.example.com/c" }, { body_contains: "b".repeat(256) }),
    });
    expect(plain.buttons).toBe(true);
    expect(Math.max(...sections(plain).map((t) => t.length))).toBeLessThan(3000);
    // with ampersands in both URLs, whatever keeps its buttons stays under 3000
    for (const n of [0, 100, 200, 300, 400]) {
      const x = msg({
        url: `https://api.example.com/${"a".repeat(1500)}${amp(n)}`,
        ...check({ url: `https://api.example.com/${amp(n)}` }, { body_contains: amp(256) }),
      });
      if (x.buttons) expect(Math.max(...sections(x).map((t) => t.length))).toBeLessThan(3000);
    }
  });

  it("any status of 200 to 299 is shown as it is", () => {
    expect(field(msg(check({}, { status: 204 })), "Check expects")).toBe(
      'status 204; body contains "order 7 shipped"',
    );
  });

  it("the host name is compared (ADR-006 A1 §7.2 item 1): case and any port do not make a second host", () => {
    for (const url of ["https://API.example.com:443/other", "https://api.example.com:8443/other"]) {
      expect(field(msg(check({ url })), "About this check")).toBeUndefined();
    }
  });

  it("both reasons are said when both hold", () => {
    const m = msg(check({ url: "https://other.example.net/x" }, { body_contains: undefined }));
    expect(field(m, "About this check")).toBe(
      "This check cannot verify the action: it does not read the action's own host; it compares no content.",
    );
  });

  it("a check that cannot be shown whole gives no buttons", () => {
    const bad: Record<string, unknown>[] = [
      check({}, { body_contains: "caf\u00e9" }),
      check({}, { body_contains: "a`b" }),
      check({}, { body_contains: "a<b" }),
      check({}, { body_contains: "x".repeat(257) }),
      check({}, { body_contains: "" }),
      check({ url: "https://api.example.com/v1/x?token=1" }),
      check({ url: "http://api.example.com/v1/x" }),
      check({}, { body_sha256: "zz" }),
      check({}, { status: 404 }),
      check({}, { status: 199 }),
      check({}, { status: 300 }),
      { verification: null },
      { verification: [] },
      { verification: "https://api.example.com/x" },
      { verification: { check: "http_check", url: "https://api.example.com/x" } },
      {
        verification: {
          check: "rest_readback",
          url: "https://api.example.com/x",
          expect: { status: 200 },
        },
      },
    ];
    for (const p of bad) {
      const m = msg(p);
      expect(m.buttons).toBe(false);
      expect(m.fields.some((f) => f.label === "Check URL")).toBe(false);
    }
  });

  it("without a check the message is what it was", () => {
    const m = msg({});
    expect(m.buttons).toBe(true);
    expect(m.fields.map((f) => f.label)).not.toContain("Check URL");
    expect(m.fields.map((f) => f.label)).not.toContain("Check expects");
  });

  it("an ended message never shows the check", () => {
    const m = buildApprovalMessage({
      promptId: ID,
      actionType: "http.request",
      agentName: "site-bot",
      estimate: { amount_micros: "0", currency: "USD" },
      expiresAt: "2026-12-26T10:00:00.000Z",
      summary: null,
      payload: { method: "GET", url: "https://api.example.com/x", ...check() },
      dashboardUrl: "https://app.levyrail.example/actions/1",
      ended: "approved",
    });
    expect(m.fields.map((f) => f.label)).not.toContain("Check URL");
  });

  it("Slack and Telegram carry the same lines", () => {
    const m = msg(check({ url: "https://other.example.net/x" }));
    expect(JSON.stringify(renderSlack(m))).toContain("https://other.example.net/x");
    expect(JSON.stringify(renderSlack(m))).toContain("cannot verify the action");
    expect(JSON.stringify(renderTelegram(m))).toContain("https://other.example.net/x");
    expect(JSON.stringify(renderTelegram(m))).toContain("cannot verify the action");
  });
});
