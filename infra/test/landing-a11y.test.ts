import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");
const pages = readdirSync(dir).filter((f) => f.endsWith(".html"));
const css = read("styles.css");

/** The declarations of the rule whose selector list is exactly `selector` (first match). */
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  return new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`, "m").exec(css)?.[1] ?? "";
}
const px = (decls: string, prop: string) =>
  Number(new RegExp(`(?:^|;|\\s)${prop}:\\s*(\\d+)px`).exec(decls)?.[1] ?? NaN);

// An accessibility and mobile sweep of the landing at 390px and 1200px with axe-core (WCAG 2.2 AA
// and best practice): what it found and fixed is pinned here.
describe("the landing is usable with a keyboard and a screen reader", () => {
  it("every table header cell has text: the empty corner of a comparison is a td", () => {
    for (const page of pages) {
      expect(read(page), page).not.toMatch(/<th\b[^>]*>\s*<\/th>/);
    }
  });

  it("a table or code block that scrolls sideways can take keyboard focus", () => {
    for (const page of ["index.html", "docs-api.html", "docs-mcp.html", "docs-receipts.html"]) {
      expect(read(page), page).toContain('<div class="table-wrap" tabindex="0">');
    }
    for (const page of ["docs-api.html", "docs-mcp.html", "docs-python.html"]) {
      expect(read(page), page).toMatch(/<div class="code" tabindex="0">\s*<pre><code>/);
    }
    for (const page of pages) {
      expect(read(page), page).not.toMatch(/(?<!<div class="code" tabindex="0">\s*)<pre>/);
    }
    expect(rule(".code")).toMatch(/overflow-x:\s*auto/);
  });

  it("the focus ring on a dark ground is the light accent (rust on near-black is about 2:1)", () => {
    expect(rule(".dark :focus-visible,\nfooter :focus-visible")).toMatch(
      /outline-color:\s*var\(--dark-accent\)/,
    );
  });
});

describe("the landing fits a 390px phone", () => {
  it("inline code in running text wraps instead of widening the page", () => {
    expect(rule("code")).toMatch(/overflow-wrap:\s*(break-word|anywhere)/);
  });

  it("links and controls that stand alone are at least 44px tall", () => {
    expect(px(rule(".brand"), "min-height")).toBeGreaterThanOrEqual(44);
    expect(px(rule(".docs-nav a"), "min-height")).toBeGreaterThanOrEqual(44);
    expect(px(rule(".faq summary"), "min-height")).toBeGreaterThanOrEqual(44);
    // 15px footer text x 1.6 line height + padding top and bottom.
    expect(15 * 1.6 + 2 * px(rule("footer a"), "padding")).toBeGreaterThanOrEqual(44);
    // 16px phone text x 1.6 line height + padding top and bottom.
    expect(16 * 1.6 + 2 * px(rule("#more + ul a"), "padding")).toBeGreaterThanOrEqual(44);
    expect(16 * 1.6 + 2 * px(rule(".faq details + p > a"), "padding")).toBeGreaterThanOrEqual(44);
    // WCAG 2.5.8: the consent checkbox is at least 24px (its label is part of the target).
    expect(px(rule(".check input"), "width")).toBeGreaterThanOrEqual(24);
    expect(px(rule(".check input"), "height")).toBeGreaterThanOrEqual(24);
  });

  it("a two-column table in a text page does not scroll on a wide screen", () => {
    expect(css).toMatch(
      /@media \(min-width: 761px\)\s*\{\s*\.page \.table-wrap table\s*\{\s*min-width:\s*0;?\s*\}/,
    );
  });
});
