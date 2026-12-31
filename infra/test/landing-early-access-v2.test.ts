// /early-access in the home page's style, and the home page's menu button on every page
// (maintainer, ops #5 8093012260 part A). The form keeps its fields, endpoint, consent text and
// privacy link; it comes first under the heading, with the agents question two lines high. Beside
// it (below it on a phone) three lines the home page already says and a small receipt marked as
// an illustration. /thanks and /try-again share the look. Every page but home carries the header
// of infra/landing/data/render-header.py, whose menu is a <details> (those pages load no script).
// Two-tenant data: N/A (static pages).
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");
const pages = readdirSync(dir).filter((f) => f.endsWith(".html"));
const css = read("styles.css");
const text = (s: string) =>
  s
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const page = read("early-access.html");
const main = /<main id="main"[\s\S]*?<\/main>/.exec(page)?.[0] ?? "";
const header = (html: string) => /<header class="top">[\s\S]*?<\/header>/.exec(html)?.[0] ?? "";
const NAV = [
  ["/#connect", "Connect"],
  ["/#demo", "How it works"],
  ["/integrations", "Integrations"],
  ["/#pricing", "Pricing"],
  ["/docs", "Docs"],
];

describe("/early-access, the home page's look", () => {
  it("puts the form right under the heading and its lead, fields unchanged", () => {
    expect(main).toMatch(/^<main id="main" class="ea">/);
    const lead = main.indexOf('<p class="lead">');
    const form = main.indexOf('<form class="form" method="post" action="/api/early-access">');
    const side = main.indexOf('<aside class="ea-side"');
    expect(main.indexOf("<h1>Get early access</h1>")).toBeGreaterThan(0);
    expect(lead).toBeGreaterThan(main.indexOf("<h1>"));
    expect(form).toBeGreaterThan(lead);
    expect(main.slice(lead, form).match(/<p\b/g)).toHaveLength(1);
    expect(side).toBeGreaterThan(main.indexOf("</form>"));
    const fields = [...main.matchAll(/<(input|textarea|button)\b[^>]*>/g)].map((m) =>
      m[0].replace(/\s+/g, " "),
    );
    expect(fields).toEqual([
      '<input id="email" name="email" type="email" required maxlength="254" autocomplete="email" />',
      '<textarea id="use" name="use" maxlength="1000" rows="2">',
      '<input id="website" name="website" type="text" tabindex="-1" autocomplete="off" />',
      '<input id="consent" name="consent" type="checkbox" value="yes" required />',
      '<button class="btn btn-p" type="submit">',
    ]);
    const order = ['id="email"', 'id="use"', 'id="consent"', 'class="cf-turnstile"', "<button"];
    const at = order.map((s) => main.indexOf(s));
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(text(main)).toContain(
      "I agree that Levyrail may use this address to write to me about early access, as described in the privacy notice",
    );
    expect(main).toContain('<a href="/privacy#early-access">privacy notice</a>');
  });

  it("keeps the agents question optional and two lines high", () => {
    expect(main).toMatch(/What do you use agents for\? <span class="hint">\(optional\)<\/span>/);
    expect(css).toMatch(/\.ea \.form textarea \{[^}]*height: calc\(2lh \+ 26px\);/);
  });

  it("shows the home hero's wash behind the heading, with home's cards", () => {
    const wash = /\n\.ea::before \{[^}]*\}/.exec(css)?.[0] ?? "";
    for (const v of ["--lr-wash-peach", "--lr-wash-pink", "--lr-wash-violet"])
      expect(wash).toContain(`var(${v})`);
    expect(css).toMatch(/\.ea \.form \{[^}]*box-shadow: var\(--lr-wash-shadow\);/);
    expect(page).toMatch(/<link rel="stylesheet" href="\/tokens\.css\?v=[0-9a-f]{10}" \/>/);
  });

  it("says what you get in three lines the home page already says, and marks the receipt as an illustration", () => {
    const side = /<aside class="ea-side"[\s\S]*?<\/aside>/.exec(main)?.[0] ?? "";
    const lines = [...side.matchAll(/<li>([^<]+)<\/li>/g)].map((m) => m[1] ?? "");
    expect(lines).toEqual([
      "Approve what matters before it runs.",
      "Levyrail checks the result at the source where it can.",
      "Show your client a signed receipt.",
    ]);
    const home = text(read("index.html"));
    for (const l of lines) expect(home).toContain(l);
    expect(side).toMatch(/<div class="receipt">/);
    expect(side).toContain(
      '<figcaption id="ea-cap" class="illus">Illustration · sample data</figcaption>',
    );
    expect(text(side)).not.toMatch(/\d+ (people|users|teams)|“|”|partner|trusted by|official/i);
  });

  it('the Turnstile box is light and fits the card: data-theme="light", data-size="flexible"', () => {
    // Cloudflare's box turned black on a phone in dark mode; the page is light only.
    expect(page).toContain(
      '<div class="cf-turnstile" data-sitekey="" data-language="en" data-theme="light" data-size="flexible" data-action="early-access"></div>',
    );
    expect(page).toContain('<textarea id="use" name="use" maxlength="1000" rows="2"></textarea>');
  });

  it("the ticks of What you get are ink, not the green of a verdict (C12)", () => {
    const tick = /\n\.ea-get li::before \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(tick).toMatch(/border-left: 2px solid var\(--ink\);/);
    expect(tick).not.toMatch(/--ok|green/);
  });

  it("/thanks and /try-again share the look, their words unchanged", () => {
    for (const [name, words] of [
      ["thanks.html", "Your request reached us."],
      ["try-again.html", "then try again."],
    ] as const) {
      const html = read(name);
      expect(html, name).toMatch(/<main id="main" class="ea">\s*<div class="wrap ea-done">/);
      expect(html, name).toMatch(/<div class="ea-card">[\s\S]*<p class="lead">/);
      expect(text(html), name).toContain(words);
    }
    expect(css).toMatch(/\.ea-card \{[^}]*box-shadow: var\(--lr-wash-shadow\);/);
  });
});

describe("the home page's menu button on every page with the header", () => {
  it.each(pages.filter((p) => p !== "index.html"))("%s", (name) => {
    const h = header(read(name));
    expect(h, name).not.toBe("");
    const bar = /<nav class="nav" aria-label="Sections">([\s\S]*?)<\/nav>/.exec(h)?.[1] ?? "";
    const menu = /<details class="menu-d">([\s\S]*?)<\/details>/.exec(h)?.[1] ?? "";
    expect(menu, `${name}: a closed <details> menu`).not.toBe("");
    expect(h).not.toMatch(/<details[^>]*\bopen\b/);
    expect(menu).toMatch(
      /<summary class="menu-btn">\s*<span class="menu-icon" aria-hidden="true"><\/span><span class="menu-text">Menu<\/span>\s*<\/summary>/,
    );
    const panel = /<nav class="menu-panel" aria-label="Menu">([\s\S]*?)<\/nav>/.exec(menu)?.[1];
    const items = (s: string) =>
      [...s.matchAll(/<a href="([^"]+)"[^>]*>([^<]+)</g)].map((m) => [m[1], m[2]]);
    expect(items(bar)).toEqual(NAV);
    expect(items(panel ?? "")).toEqual(NAV);
  });

  it("home keeps its scripted button; the details menu shows only where home's does", () => {
    expect(read("index.html")).toMatch(/<button\s+class="menu-btn"/);
    expect(css).toMatch(/\n\.menu-d \{\s*display: none;\s*\}/);
    expect(css).toMatch(
      /@media \(max-width: 1000px\) \{\s*\.menu-d \{\s*display: block;\s*\}\s*\.menu-d > \.menu-btn \{\s*display: inline-flex;/,
    );
  });
});
