import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");
const css = read("styles.css");
const pages = [
  "docs",
  "docs-quickstart",
  "docs-mcp",
  "docs-python",
  "docs-api",
  "docs-receipts",
  "receipt-standard",
];
const links = (html: string) => [...html.matchAll(/<a href="([^"]+)"/g)].map((m) => m[1]);

// The docs menu on a phone: one closed row that opens on a tap (the maintainer's report on
// /docs-receipts at 390px). The block of CSS is one piece, so a test can read it whole.
const phone = css.slice(css.indexOf("/* The docs menu on a phone"));
const block = phone.slice(0, phone.indexOf("\n/* ", 10));

describe("the docs menu on a phone", () => {
  it.each(pages)(
    "%s has the list for wide screens and a closed <details> row for phones",
    (page) => {
      const html = read(page + ".html");
      const nav = /<nav class="docs-nav"[^>]*>([\s\S]*?)<\/nav>/.exec(html)?.[1] ?? "";
      expect(nav).toContain('<ul class="docs-nav-list">');
      const details = /<details class="docs-menu">([\s\S]*?)<\/details>/.exec(nav)?.[1] ?? "";
      expect(details, "a <details> that is closed (no open attribute)").not.toBe("");
      expect(nav).not.toMatch(/<details[^>]*\bopen\b/);
      // the row names the current page, and both lists hold the same seven links
      const current = /aria-current="page">([^<]+)</.exec(nav)?.[1] ?? "";
      expect(current).not.toBe("");
      expect(details).toMatch(new RegExp(`<summary>Docs: ${current}</summary>`));
      const listLinks = links(/<ul class="docs-nav-list">([\s\S]*?)<\/ul>/.exec(nav)?.[1] ?? "");
      expect(listLinks).toHaveLength(7);
      expect(links(details)).toEqual(listLinks);
      expect(details.match(/aria-current="page"/g)).toHaveLength(1);
      expect(html).not.toMatch(/<script/); // no script: the CSP and the page stay as they are
    },
  );

  it("only a phone sees the row, and only a wide screen sees the list", () => {
    expect(block).toMatch(/\.docs-menu\s*\{\s*display:\s*none;?\s*\}/); // wide: hidden
    expect(block).toMatch(/@media \(max-width: 640px\)/);
    expect(block).toMatch(/\.docs-nav \.docs-nav-list\s*\{\s*display:\s*none/); // phone: list hidden
    expect(block).toMatch(/\.docs-menu\s*\{\s*display:\s*block/); // phone: row shown
  });

  it("the row is a 44px target with a visible edge, and the chevron turns on open", () => {
    const summary = /\.docs-menu summary\s*\{([^}]*)\}/.exec(block)?.[1] ?? "";
    expect(summary).toMatch(/min-height:\s*(4[4-9]|[5-9]\d)px/);
    expect(summary).toMatch(/border:\s*1px solid var\(--line\)/);
    expect(block).toMatch(/\.docs-menu\[open\] summary::after\s*\{[^}]*rotate/);
    expect(block).not.toMatch(/transition|animation/); // nothing moves, so reduced motion needs no case
  });

  it("the page starts under the header with no empty band, and the pill stays on one line", () => {
    expect(block).toMatch(/\.docs\.page\s*\{\s*padding-top:\s*(\d|1\d|2\d)px/);
    expect(block).toMatch(/\.docs \.draft\s*\{\s*white-space:\s*nowrap/);
    expect(block).toMatch(/\.draft-long\s*\{\s*display:\s*none/);
  });

  it("the pill reads in full on a wide screen and short on a phone, in every docs page", () => {
    for (const page of pages) {
      const pill = /<p class="draft">([\s\S]*?)<\/p>/.exec(read(page + ".html"))?.[1] ?? "";
      expect(pill.trim(), page).toBe(
        'PRE-LAUNCH · <span class="draft-long">final at launch in </span>January 2027',
      );
      expect(pill.replace(/<[^>]+>/g, "").trim(), page).toBe(
        "PRE-LAUNCH · final at launch in January 2027",
      );
    }
  });

  it("the unchanged rules for a wide screen are still there (44px links, sticky list)", () => {
    expect(css).toMatch(/\.docs-nav a\s*\{[^}]*min-height:\s*44px/);
    expect(css).toMatch(/\.docs-nav\s*\{[^}]*position:\s*sticky/);
  });
});
