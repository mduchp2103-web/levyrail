// The footer every page shares (ops #4, maintainer 24/12 11:29): one block, printed by
// infra/landing/data/render-footer.py. Since home v2 (rule 9 8086646746) a light band: headings in
// the text colour and 600, links muted with no underline at rest, text colour and underlined on
// hover and focus. Six columns (Product, Features, Developers, Learn, Company, Legal), with short
// Learn titles; Privacy, Terms and Security are the Legal column, and the bottom row holds the
// logo and the year, Status and the small print. Legal links are not repeated under Company. No
// social icons.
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

  it("groups: Product, Features, Developers, Learn, Company and Legal, then Status, the disclaimer and the year", () => {
    const heads = [...block.matchAll(/<h2>([^<]+)<\/h2>/g)].map((m) => m[1]);
    expect(heads).toEqual(["Product", "Features", "Developers", "Learn", "Company", "Legal"]);
    const company = /<h2>Company<\/h2>[\s\S]*?<\/ul>/.exec(block)?.[0] ?? "";
    expect(company).not.toMatch(/privacy|terms|security|status/);
    const legal = /<h2>Legal<\/h2>[\s\S]*?<\/ul>/.exec(block)?.[0] ?? "";
    expect([...legal.matchAll(/href="([^"]+)"/g)].map((m) => m[1])).toEqual([
      "/privacy",
      "/terms",
      "/security",
    ]);
    expect(block).toMatch(/<a href="\/status">Status<\/a>/);
    expect(block).toMatch(/<p class="fine">[^<]+<\/p>\s*<\/div>\s*<\/div>\s*<\/footer>$/);
    // the year is in .f-mark
    expect(block).toMatch(/<p class="f-mark">[\s\S]*?<span>© 2026 Levyrail<\/span>\s*<\/p>/);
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

  it("styles: 600 headings in the text colour, muted links with no underline at rest, underline on hover and focus", () => {
    expect(rule("footer h2")).toMatch(/font: 600 /);
    expect(rule("footer h2")).toMatch(/color: var\(--lr-color-text\);/);
    expect(rule("footer a")).toMatch(/color: var\(--lr-color-text-muted\);/);
    expect(rule("footer a")).toMatch(/text-decoration: none;/);
    expect(rule("footer a")).toMatch(/padding: 10px 0;/);
    expect(css).toMatch(
      /\nfooter a:hover,\nfooter a:focus-visible \{\s*color: var\(--lr-color-text\);\s*text-decoration: underline;/,
    );
  });
});
