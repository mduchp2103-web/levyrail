// The proof layer on the home page (ops #4 8004758753): under the flow figure in #how (which holds
// the five steps since the home page pass), before its link to the full page, four cards in the figure's style. Each card has its own "At launch" label, its one
// switch point, until it runs in production. No compliance, certification or legal claim, no
// token, no price. Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const html = readFileSync(resolve(import.meta.dirname, "../landing/public/index.html"), "utf8");
const text = (s: string) =>
  s
    .replace(/<[^>]+>/g, " ")
    .replace(/&#39;|&rsquo;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
const how = /<section id="how"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
const proof = /<div class="proof"[\s\S]*?<\/ul>\s*<\/div>/.exec(how)?.[0] ?? "";
const cards = [...proof.matchAll(/<li class="flow-node proof-node">[\s\S]*?<\/li>/g)].map(
  (m) => m[0],
);

describe("home page: the proof layer", () => {
  it("sits in #how, after the flow figure and before the link to How Levyrail works", () => {
    const at = (s: string) => how.indexOf(s);
    expect(at('<div class="proof"')).toBeGreaterThan(at("</figure>"));
    expect(at('<div class="proof"')).toBeLessThan(at('href="/how-it-works"'));
    expect(text(proof)).toContain("Proof your client can check without trusting us.");
  });

  it("has the four cards in order; the first three are At launch, the EU time stamp Coming soon", () => {
    expect(cards.map((c) => /<span class="flow-k">([^<]+)</.exec(c)?.[1])).toEqual([
      "Signed",
      "One link",
      "On-chain on Base",
      "EU time stamp",
    ]);
    // coordinator 8011512743, C13 8010952123: the time stamp is not certain for launch
    const tags = cards.map((c) =>
      [...c.matchAll(/<span class="tag[^"]*">([^<]+)</g)].map((m) => m[1]),
    );
    expect(tags).toEqual([["At launch"], ["At launch"], ["At launch"], ["Coming soon"]]);
  });

  it("says what each card does, in the maintainer's words", () => {
    const t = cards.map(text);
    expect(t[0]).toContain(
      "Every receipt is signed. Anyone you share a receipt with can check its signature with our public key.",
    );
    expect(t[1]).toContain("Send your client a public page with a QR code. No account needed.");
    expect(t[2]).toContain(
      "Once a day, one fingerprint of the day's receipts is written to Base, with a link to see it on Basescan. No receipt content goes on-chain.",
    );
    expect(t[2]).toContain("Solana: planned.");
    expect(t[3]).toContain(
      "The same daily fingerprint gets a time stamp from an EU time-stamping authority (eIDAS, RFC 3161).",
    );
  });

  it("makes no certification, compliance or legal claim, and names no token or price", () => {
    const t = text(proof);
    expect(t).not.toMatch(
      /qualified|certified|compliant|compliance|legally binding|token|partner/i,
    );
    expect(t).not.toMatch(/[$€£]\s?\d|\bUSD\b|\bEUR\b|\bETH\b|\bSOL\b/);
    expect(proof).not.toMatch(/<img|<svg/);
  });
});
