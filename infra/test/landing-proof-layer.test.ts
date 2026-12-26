// The proof layer on the home page (ops #4 8004758753): since home v2 (rule 9 8086496547) its own
// section, 05 Proof, with two cards: Base and the EU time stamp. Each card has its own label, its
// one switch point, until it runs in production, and says it is an illustration. No compliance,
// certification or legal claim, no token, no price. Two-tenant data: N/A (static text).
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
const section = /<section id="proof"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
const proof = /<ul class="pf-cards"[\s\S]*?<\/ul>/.exec(section)?.[0] ?? "";
const cards = [...proof.matchAll(/<li class="flow-node pf-card">[\s\S]*?<\/li>/g)].map((m) => m[0]);

describe("home page: the proof layer", () => {
  it("is its own section, 05 Proof, with the cards in it", () => {
    expect(section).not.toBe("");
    expect(proof).not.toBe("");
    expect(text(section)).toContain(
      "Proof your client can check: that Levyrail recorded it, and that the record has not changed since.",
    );
  });

  it("has the two cards in order; Base is At launch, the EU time stamp Coming soon", () => {
    expect(cards.map((c) => /<span class="flow-k">([^<]+)</.exec(c)?.[1])).toEqual([
      "Base",
      "EU time stamp",
    ]);
    // coordinator 8011512743, C13 8010952123: the time stamp is not certain for launch
    const tags = cards.map((c) =>
      [...c.matchAll(/<span class="tag[^"]*">([^<]+)</g)].map((m) => m[1]),
    );
    expect(tags).toEqual([
      ["At launch", "Illustration"],
      ["Coming soon", "Illustration"],
    ]);
  });

  it("says what each card does, in the maintainer's words", () => {
    const t = cards.map(text);
    expect(t[0]).toContain("No receipt content goes on-chain.");
    expect(t[1]).toContain("(eIDAS, RFC 3161)");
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
