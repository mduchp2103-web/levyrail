// The footer every landing page shares (ops #5 8086146457; layout 8086192514): six short columns
// with one heading each, at most six links a column, every link to a page or a home section that
// exists, then the bottom row with the logo, the year and Status. Two-tenant data: N/A (static text).
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");
const footer = (html: string) => /<footer>[\s\S]*?<\/footer>/.exec(html)?.[0] ?? "";
const block = footer(read("index.html"));
const css = read("styles.css");
const cols = [...block.matchAll(/<div>\s*<h2>([^<]+)<\/h2>\s*<ul>([\s\S]*?)<\/ul>\s*<\/div>/g)].map(
  (m) => ({
    head: m[1] ?? "",
    hrefs: [...(m[2] ?? "").matchAll(/href="([^"]+)"/g)].map((h) => h[1] ?? ""),
  }),
);

describe("footer: six columns and a bottom row", () => {
  it("has the six headings in order", () => {
    expect(cols.map((c) => c.head)).toEqual([
      "Product",
      "Features",
      "Developers",
      "Learn",
      "Company",
      "Legal",
    ]);
  });

  it("keeps each column to six links or fewer", () => {
    for (const c of cols) {
      expect(c.hrefs.length, c.head).toBeGreaterThan(0);
      expect(c.hrefs.length, c.head).toBeLessThanOrEqual(6);
    }
  });

  it("links only pages and home sections that exist", () => {
    const home = read("index.html");
    for (const h of [...block.matchAll(/href="([^"]+)"/g)].map((m) => m[1] ?? "")) {
      if (h.startsWith("mailto:")) continue;
      if (h.startsWith("/#")) {
        expect(home, h).toContain(`id="${h.slice(2)}"`);
        continue;
      }
      const page = h === "/" ? "index.html" : `${h.slice(1)}.html`;
      expect(existsSync(resolve(dir, page)), h).toBe(true);
    }
  });

  it("ends with the logo, the year and Status, after one thin line", () => {
    const base = /<div class="f-base">[\s\S]*?<\/div>/.exec(block)?.[0] ?? "";
    expect(base).toContain('src="/logo.svg"');
    expect(base).toContain("© 2026 Levyrail");
    expect(base).toMatch(/<a href="\/status">Status<\/a>/);
    expect(/\nfooter \.f-base \{[^}]*\}/.exec(css)?.[0]).toMatch(/border-top: 1px solid/);
  });

  it("lays the columns out six, three and two across", () => {
    expect(css).toMatch(
      /\nfooter \.f-cols \{[^}]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/,
    );
    expect(css).toMatch(
      /@media \(min-width: 640px\) \{\s*footer \.f-cols \{\s*grid-template-columns: repeat\(3, minmax\(0, 1fr\)\);/,
    );
    expect(css).toMatch(
      /@media \(min-width: 1024px\) \{\s*footer \.f-cols \{\s*grid-template-columns: repeat\(6, minmax\(0, 1fr\)\);/,
    );
  });

  it("is the same block on every page", () => {
    const pages = readdirSync(dir).filter((f) => f.endsWith(".html"));
    expect(pages.length).toBeGreaterThan(30);
    for (const p of pages) expect(footer(read(p)), p).toBe(block);
  });
});
