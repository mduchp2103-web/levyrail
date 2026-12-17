// The two x402 pages of the landing (C6) say what the code on main does, no more (coordinator,
// #278 7554340726): wallet limits and the check of each x402 payment are live (routes of PR #1013,
// migrations 0080 and 0081; docs/api-spec-v1.md §4.14), so no "being built" hedge is left; what is
// still `planned` (the receipt's x402 block) is marked "coming". Facts: per-payment, per-day and
// per-month limits checked at propose (0060 wallet_hold), a closed list of USDC on Base and Base
// Sepolia (packages/x402-payment/src/assets.ts), a failed report with a transaction goes UNKNOWN
// and keeps its hold (0080). Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string): string => readFileSync(resolve(dir, name), "utf8");
const text = (html: string): string =>
  html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style)[\s\S]*?<\/\1>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");
const main = (html: string): string => /<main[\s>][\s\S]*?<\/main>/.exec(html)?.[0] ?? "";

const pages = ["ai-agent-spending-limits.html", "what-is-x402.html"] as const;

const UNKNOWN_SENTENCE =
  "A payment reported as failed with a transaction becomes UNKNOWN, and its amount stays held until a person resolves it.";
const LIMIT_SENTENCE =
  "A payment that would go over its per-payment, per-day or per-month limit is refused when the agent proposes it.";
const ASSETS_SENTENCE = "Only one stablecoin on Base, and its test token on Base Sepolia.";

describe("x402 pages say what the code on main does", () => {
  it.each(pages)("%s: no launch hedge on a live feature", (page) => {
    const html = read(page);
    expect(html).not.toMatch(/being built for launch|Wallet limits are built/i);
    expect(text(main(html))).not.toMatch(/\bat launch\b/i);
  });

  it.each(pages)(
    "%s: the per-day and per-month check, the closed asset list and UNKNOWN",
    (page) => {
      const t = text(main(read(page)));
      expect(t).toContain(LIMIT_SENTENCE);
      expect(t).toContain(ASSETS_SENTENCE);
      expect(t).toContain(UNKNOWN_SENTENCE);
      expect(t).toContain("Levyrail holds no wallet keys and no funds");
    },
  );

  it("the spending limits page states the re-check, the token limit and the receipt block as coming", () => {
    const t = text(main(read("ai-agent-spending-limits.html")));
    expect(t).toContain(
      "If, before the token, a person lowers the per-payment limit below the amount, removes the recipient or sets a limit to zero, the payment is invalidated.",
    );
    expect(t).toContain("Once the agent has its token, a lower limit cannot stop that payment.");
    expect(t).toContain("Showing the wallet's limits on the receipt is coming.");
  });
});
