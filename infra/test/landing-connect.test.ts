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
    expect(text(hero)).toContain(
      "Works with the agents you already run: n8n, MCP, SDK or API. At launch.",
    );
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

  it("four cards, n8n first and widest; At launch is said once, in the eyebrow", () => {
    const cards = [...connect.matchAll(/<li class="card connect-card[^"]*">[\s\S]*?<\/li>/g)].map(
      (m) => m[0],
    );
    expect(cards.map((c) => /<h3>(\w+)/.exec(c)?.[1])).toEqual(["n8n", "MCP", "SDK", "API"]);
    expect(cards[0]).toContain("connect-wide");
    for (const c of cards) expect(c).not.toMatch(/At launch/i);
    expect(text(connect).match(/at launch/gi)).toHaveLength(2); // the eyebrow and the sources line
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
    const row = /n8n Verify step[^.]*\.[^.]*\./.exec(page)?.[0] ?? "";
    expect(row).toMatch(/Planned for launch and not released yet/);
    expect(page).toMatch(/planned for launch and says so in its row/);
  });
});
