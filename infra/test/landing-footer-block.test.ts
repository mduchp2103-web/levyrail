// The footer every page shares (ops #4, maintainer 24/12 11:29): one block, printed by
// infra/landing/data/render-footer.py. Headings white and 600, links muted grey with no underline at
// rest, white and underlined on hover and focus. On a desktop Product, Company and Learn share a
// row; below 1000px Product and Company sit side by side and Learn spans the width, with short
// titles. Then Privacy, Terms, Security and Status in one row above the small print and the year
// line. Legal links are not repeated under Company. No social icons.
// Two-tenant data: N/A (static text).
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../landing");
const pub = resolve(root, "public");
const pages = readdirSync(pub).filter((f) => f.endsWith(".html"));
const css = readFileSync(resolve(pub, "styles.css"), "utf8");
const block = execFileSync("python3", [resolve(root, "data/render-footer.py")], {
  encoding: "utf8",
}).trimEnd();
const footer = (page: string) =>
  / {4}<footer>[\s\S]*?<\/footer>/.exec(readFileSync(resolve(pub, page), "utf8"))?.[0] ?? "";
const rule = (sel: string) => {
  const i = css.indexOf(`\n${sel} {`);
  return i < 0 ? "" : css.slice(i, css.indexOf("\n}", i + 1));
};

describe("footer: one block on every page", () => {
  it("every page's footer is exactly the printed block", () => {
    expect(pages.length).toBeGreaterThan(30);
    for (const page of pages) expect(footer(page), page).toBe(block);
  });

  it("groups: Product and Company, Learn, then the legal row, the disclaimer and the year", () => {
    const heads = [...block.matchAll(/<h2>([^<]+)<\/h2>/g)].map((m) => m[1]);
    expect(heads).toEqual(["Product", "Company", "Learn"]);
    const company = /<h2>Company<\/h2>[\s\S]*?<\/ul>/.exec(block)?.[0] ?? "";
    expect(company).not.toMatch(/privacy|terms|security|status/);
    const legal = /<ul class="f-legal">[\s\S]*?<\/ul>/.exec(block)?.[0] ?? "";
    expect([...legal.matchAll(/href="([^"]+)"/g)].map((m) => m[1])).toEqual([
      "/privacy",
      "/terms",
      "/security",
      "/status",
    ]);
    expect(block).toMatch(/<p class="fine">© 2026 Levyrail<\/p>\s*<\/div>\s*<\/div>\s*<\/footer>$/);
    expect(block).not.toMatch(/twitter|x\.com|linkedin|github\.com|social/i);
  });

  it("Learn titles are short enough for one line each", () => {
    const learn = /<h2>Learn<\/h2>[\s\S]*?<\/ul>/.exec(block)?.[0] ?? "";
    const titles = [...learn.matchAll(/>([^<]+)<\/a>/g)].map((m) => m[1] ?? "");
    expect(titles.length).toBeGreaterThan(0);
    expect(titles.length).toBeLessThanOrEqual(6);
    for (const t of titles) expect(t.length, t).toBeLessThanOrEqual(18);
  });

  it("no two footer links share a name (WCAG 2.4.4, C9 should-fix)", () => {
    const names = [...block.matchAll(/<a [^>]*>([^<]+)<\/a>/g)].map((m) => (m[1] ?? "").trim());
    expect(names.length).toBeGreaterThan(15);
    expect(new Set(names).size).toBe(names.length);
  });

  it("styles: white 600 headings, muted links with no underline at rest, underline on hover and focus", () => {
    expect(rule("footer h2")).toMatch(/font: 600 /);
    expect(rule("footer h2")).toMatch(/color: var\(--dark-ink\);/);
    expect(rule("footer a")).toMatch(/color: var\(--dark-muted\);/);
    expect(rule("footer a")).toMatch(/text-decoration: none;/);
    expect(rule("footer a")).toMatch(/padding: 10px 0;/);
    expect(css).toMatch(
      /\nfooter a:hover,\nfooter a:focus-visible \{\s*color: var\(--dark-ink\);\s*text-decoration: underline;/,
    );
  });
});
