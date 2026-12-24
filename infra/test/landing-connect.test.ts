// "Verify only" on the home page (ops #4 8004820562, 8004992070 B): the second section, right after
// the hero, reached from the hero's second button and the first nav item. Four ways in, n8n first
// and widest, each with its own "At launch" label (one switch point per card). It needs a free
// account (never "no account"), names no price, and keeps its daily number apart from actions.
// Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const html = readFileSync(resolve(import.meta.dirname, "../landing/public/index.html"), "utf8");
const text = (s: string) =>
  s
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
const main = /<main[\s>][\s\S]*?<\/main>/.exec(html)?.[0] ?? "";
const sections = [...main.matchAll(/<section\b[^>]*>/g)].map((m) => m[0]);
const connect = /<section id="connect"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
const hero = /<section class="hero">[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";

describe("home page: verify only (#connect)", () => {
  it("is the second section, right after the hero", () => {
    expect(sections[0]).toContain('class="hero"');
    expect(sections[1]).toContain('id="connect"');
  });

  it("the hero's second button and the first nav item lead to it; the headline stays", () => {
    expect(hero).toContain('<a class="btn btn-s" href="#connect">Add it to your agents</a>');
    expect(hero).toContain("<h1>Prove your AI agents did the work.</h1>");
    const nav = /<nav class="nav"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "";
    expect([...nav.matchAll(/href="([^"]+)"/g)].map((m) => m[1]).slice(0, 2)).toEqual([
      "#connect",
      "#how",
    ]);
  });

  it("says what it is, in the maintainer's words", () => {
    const t = text(connect);
    expect(t).toContain("Verify only · at launch");
    expect(t).toContain("Keep your agents. Add the proof.");
    expect(t).toContain(
      "Keep the tools you run. When your agent finishes, call Levyrail. It reads the result back at the source and gives you a signed receipt. No plan needed.",
    );
    expect(t).toContain("Your agent finishes Levyrail reads the source you get a signed receipt");
    expect(t).toContain(
      "Pay per verification, and agents that pay by themselves over x402: planned.",
    );
  });

  it("n8n first and widest, then MCP, SDK and API as tabs; both say At launch the same way", () => {
    const cards = [...connect.matchAll(/<div class="card connect-card[^"]*"[^>]*>/g)].map(
      (m) => m[0],
    );
    expect(cards).toHaveLength(2);
    expect(cards[0]).toContain("connect-wide");
    expect(cards[1]).toContain("ctabs");
    const tabs = [...connect.matchAll(/<label class="ctab"[^>]*>([^<]+)</g)].map((m) => m[1]);
    expect(tabs).toEqual(["MCP", "SDK", "API"]);
    const n8n =
      /<div class="card connect-card connect-wide">[\s\S]*?<\/figure>/.exec(connect)?.[0] ?? "";
    expect(n8n).toContain('<span class="connect-kind">At launch</span>'); // maintainer, 8007459443
    // the eyebrow, the two cards' labels, the three-steps lead and the sources line
    expect(text(connect).match(/at launch/gi)).toHaveLength(5);
  });

  it("needs a free account, names no price, and keeps the two daily numbers apart", () => {
    const t = text(connect);
    expect(t).toContain(
      "Free during launch: 20 verifications a day with a free account, counted apart from actions.",
    );
    expect(t).not.toMatch(/no (account|sign-?up)/i);
    expect(t).not.toMatch(/[$€£]\s?\d|\d\s?(USD|EUR)|per month/i);
    expect(text(html).match(/\d+ actions per day/g)).toHaveLength(1);
  });

  it("on /integrations the n8n Verify step is at launch and says it is not released yet", () => {
    const page = text(
      readFileSync(resolve(import.meta.dirname, "../landing/public/integrations.html"), "utf8"),
    );
    const row = /n8n At launch A Levyrail Verify step[^.]*\.[^.]*\./.exec(page)?.[0] ?? "";
    expect(row).toMatch(/Planned for launch and not released yet/);
    expect(page).toMatch(/only Live has run in production with a real account/);
  });
});
