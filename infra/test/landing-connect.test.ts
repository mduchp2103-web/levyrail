// "Verify only" on the home page (ops #4 8004820562, 8004992070 B): the second section, right after
// the hero, reached from the hero's second button and the first nav item. Four ways in, as four
// tabs of one card (home v2, rule 9 8086496547), each with its own /integrations label from
// infra/landing/data/integrations.json. It needs a free account (never "no account"), names no
// price, and keeps its daily number apart from actions. Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const data = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../landing/data/integrations.json"), "utf8"),
) as { rows: { items: { name: string; label: string }[] }[] };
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
      "#demo",
    ]);
  });

  it("says what it is, in the maintainer's words", () => {
    const t = text(connect);
    expect(t).toContain("01 · Connect");
    expect(t).toContain("Keep your agents. Add the proof.");
    expect(t).toContain(
      "Copy one prompt, let your agent add Levyrail, and approve its first action. No plan needed.",
    );
    expect(t).toContain(
      "Pay per verification, and agents that pay by themselves over x402: planned.",
    );
  });

  it("MCP, SDK, API and n8n as tabs of one card, each with its /integrations label", () => {
    const cards = [...connect.matchAll(/<div class="card connect-card[^"]*"[^>]*>/g)].map(
      (m) => m[0],
    );
    expect(cards).toHaveLength(1);
    expect(cards[0]).toContain("ctabs");
    const tabs = [...connect.matchAll(/<label class="ctab"[^>]*>([^<]+)</g)].map((m) => m[1]);
    expect(tabs).toEqual(["MCP", "SDK", "API", "n8n"]);
    // Each tab shows its own /integrations label, read from the data file.
    const items = data.rows.flatMap((r) => r.items);
    const label = (name: string) => items.find((i) => i.name === name)?.label ?? "(none)";
    const panel = (k: string) =>
      new RegExp(`<div class="ctab-panel ctab-p-${k}">[\\s\\S]*?</div>`).exec(connect)?.[0] ?? "";
    const names = { mcp: "MCP", sdk: "Python", api: "REST API", n8n: "n8n" };
    for (const [k, name] of Object.entries(names))
      expect(text(panel(k)), k).toMatch(new RegExp("^" + label(name)));
    expect(text(panel("n8n"))).toContain("Planned for launch and not released yet.");
    // the n8n tab's label and the SDK's "on PyPI at launch"
    expect(text(connect).match(/at launch/gi)).toHaveLength(2);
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
