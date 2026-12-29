// F14-20: Slack refuses a section of more than 3,000 characters, and an `&` is written as five. An
// approval message that would be longer has no buttons and shows its URL on the dashboard only, so it
// always arrives, with or without a declared check.
import { describe, expect, it } from "vitest";
import { buildApprovalMessage } from "../src/message.js";
import { renderSlack } from "../src/slack.js";

const message = (url: string, agentName = "Agent", verification?: unknown) =>
  buildApprovalMessage({
    promptId: "0190a000-0000-7000-8000-000000000001",
    actionType: "http.request",
    agentName,
    estimate: { amount_micros: "1000", currency: "USD" },
    expiresAt: "2026-12-28T12:00:00.000Z",
    summary: "&".repeat(400),
    payload: { method: "POST", url, ...(verification === undefined ? {} : { verification }) },
    dashboardUrl: "https://app.example.com/actions/1",
  });
const longest = (m: ReturnType<typeof message>) =>
  Math.max(
    ...renderSlack(m).blocks.flatMap((b) =>
      b.type === "section" ? [(b["text"] as { text: string }).text.length] : [],
    ),
  );
const at = (path: string) => `https://api.example.com/${path}`;

describe("an approval message fits one Slack section (F14-20)", () => {
  it("a URL of ampersands and no check: no buttons, and it can be sent", () => {
    const m = message(at("&".repeat(2000)));
    expect(m.buttons).toBe(false);
    expect(longest(m)).toBeLessThanOrEqual(3000);
  });

  it("at every length and with the longest names: buttons with the whole URL, or none", () => {
    const seen = new Set<boolean>();
    for (const agent of ["Agent", "&".repeat(80), "<".repeat(80)])
      for (let n = 0; n <= 2000; n += 7)
        for (const check of [
          undefined,
          { check: "http_check", url: at("c"), expect: { status: 200 } },
        ]) {
          const url = at("&".repeat(n));
          const m = message(url, agent, check);
          seen.add(m.buttons);
          expect(longest(m)).toBeLessThanOrEqual(3000);
          expect(m.fields.some((f) => f.label === "URL" && f.value === url)).toBe(m.buttons);
        }
    expect(seen).toEqual(new Set([true, false]));
  });

  it("a long URL without an ampersand keeps its buttons, as before", () => {
    expect(message(at("a".repeat(2000))).buttons).toBe(true);
  });
});
