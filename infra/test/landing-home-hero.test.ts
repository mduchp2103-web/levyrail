// The home page pass (maintainer, ops #4, 23/12): a short hero (the headline, one grey line, two
// buttons, a row of section links and one "at launch" line), a receipt complete from the first
// paint, the same five items in the desktop nav and in a phone menu that keyboards and screen
// readers can use. Two-tenant data: N/A (static page).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const html = readFileSync(resolve(dir, "index.html"), "utf8");
const css = readFileSync(resolve(dir, "styles.css"), "utf8");
const js = readFileSync(resolve(dir, "menu.js"), "utf8");
const text = (s: string) =>
  s
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const hero = /<section class="hero">[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
const copy = hero.replace(/<figure[\s\S]*?<\/figure>/g, "");

describe("home page hero, the short version", () => {
  it("says one line under the headline, in grey, and no long paragraph", () => {
    expect(text(/<h1>[\s\S]*?<\/h1>/.exec(hero)?.[0] ?? "")).toBe(
      "Prove your AI agents did the work.",
    );
    expect(text(/<p class="sub">[\s\S]*?<\/p>/.exec(hero)?.[0] ?? "")).toBe(
      "Approve what matters before it runs. Verify the result at the source. Show your client a signed receipt.",
    );
    expect(copy).not.toContain('class="lead"');
    expect(css).toMatch(/\.sub \{[^}]*color: var\(--muted\);/);
  });

  it("has the two buttons, then four section links that exist on the page", () => {
    const buttons = [...copy.matchAll(/<a class="btn[^"]*" href="([^"]+)">([^<]+)</g)];
    expect(buttons.map((m) => [m[1], m[2]])).toEqual([
      ["/early-access", "Get early access"],
      ["#connect", "Add it to your agents"],
    ]);
    const row = /<ul class="hero-links"[\s\S]*?<\/ul>/.exec(copy)?.[0] ?? "";
    const links = [...row.matchAll(/href="[#/]([^"]+)">([^<]+)</g)];
    expect(links.map((m) => m[2])).toEqual([
      "Approvals",
      "Budget limits",
      "Kill switch",
      "Signed receipts",
    ]);
    for (const m of links.slice(0, 3)) expect(html, m[1]).toContain(`id="${m[1]}"`);
    expect(row).toContain('<a href="/docs-receipts">Signed receipts</a>');
  });

  it("names Base and the eIDAS timestamp as at launch, with no link, no Solana and no claim", () => {
    const proof = /<p class="hero-proof">[\s\S]*?<\/p>/.exec(copy)?.[0] ?? "";
    expect(text(proof)).toBe(
      "At launch: receipts anchored on Base. Next: an EU time stamp (eIDAS).",
    );
    expect(text(proof)).not.toContain("RFC 3161"); // the standard is named in the proof layer only
    expect(proof).not.toContain("<a ");
    expect(text(copy)).not.toMatch(/Solana|qualified|certified|compliant|legally binding|token/i);
  });

  it("shows the receipt complete from the first paint: only the stamp moves", () => {
    expect(css).not.toMatch(/\.hero \.receipt :is\(dt, dd\)[^{]*\{[^}]*animation/);
    expect(css).not.toMatch(/@keyframes hero-row/);
    expect(css).toMatch(/\.hero-stamp > \.b-ok \{[^}]*animation: hero-verified/);
  });
});

describe("home page navigation", () => {
  const nav = /<nav class="nav" id="site-nav"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "";

  it("has the same five items for desktop and the phone menu", () => {
    expect([...nav.matchAll(/<a href="([^"]+)">([^<]+)</g)].map((m) => [m[1], m[2]])).toEqual([
      ["#connect", "Connect"],
      ["#how", "How it works"],
      ["/integrations", "Integrations"],
      ["#pricing", "Pricing"],
      ["/docs", "Docs"],
    ]);
  });

  it("the menu button controls the nav, starts hidden for no-script, and the script loads from our own origin", () => {
    const button = (/<button\s+class="menu-btn"[^>]*>/.exec(html)?.[0] ?? "").replace(/\s+/g, " ");
    expect(button).toBe(
      '<button class="menu-btn" type="button" aria-expanded="false" aria-controls="site-nav" hidden >',
    );
    expect(html).toContain('<script src="/menu.js" defer></script>');
    expect(html).not.toMatch(/\sstyle=|\son[a-z]+=/);
  });

  it("the menu button is at least a 44px target both ways (C12)", () => {
    const rule = /\n\.menu-btn \{[^}]*\}/.exec(css)?.[0] ?? "";
    expect(rule).toMatch(/min-height: 44px;/);
    expect(rule).toMatch(/min-inline-size: 44px;/);
  });

  it("the script opens and closes by aria-expanded, keeps focus inside, and closes on Escape", () => {
    expect(js).toContain("button.hidden = false;");
    expect(js).toMatch(/setAttribute\("aria-expanded", "true"\)/);
    expect(js).toMatch(/setAttribute\("aria-expanded", "false"\)/);
    expect(js).toMatch(/event\.key === "Escape"/);
    expect(js).toMatch(/event\.key !== "Tab"/);
    expect(js).toContain("button.focus()");
    expect(js).not.toMatch(/innerHTML|eval\(|fetch\(|localStorage|document\.cookie/);
  });
});
