// The guide and comparison pages of C6 were reached only from each other and the sitemap, so
// search engines saw them as orphans (C6 request to C5). Every C5 page with a footer now has a
// Learn column with the six entry pages, the home page's "How it works" section links the full
// page, and the footer grid has a track for the new column. C6 pages regenerate their own footer
// and are not checked here. Two-tenant data: N/A (static text).
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");

const C6 =
  /^(how-it-works|levyrail-vs-.*|approve-ai-agent-actions|verify-ai-agent-actions|ai-agents-wordpress|mcp-agent-approval|ai-agent-.*|human-in-the-loop-.*|when-should-.*|what-is-x402|guide-.*)\.html$/;

const learn = [
  "/how-it-works",
  "/levyrail-vs-approval-tools",
  "/approve-ai-agent-actions",
  "/verify-ai-agent-actions",
  "/ai-agents-wordpress",
  "/mcp-agent-approval",
];

const footer = (html: string) => /<footer[\s>][\s\S]*?<\/footer>/.exec(html)?.[0] ?? "";
const columns = (f: string) => [...f.matchAll(/<div>([\s\S]*?)<\/div>/g)].map((m) => m[1] ?? "");
const hrefs = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);

const pages = readdirSync(dir)
  .filter((f) => f.endsWith(".html") && !C6.test(f))
  .filter((f) => footer(read(f)) !== "");

describe("C5 pages link the C6 guides from the footer", () => {
  it("covers the home page and the other C5 pages", () => {
    expect(pages).toContain("index.html");
    expect(pages.length).toBeGreaterThanOrEqual(15);
  });

  it.each(pages)("%s has a Learn column with the six entry pages, in order", (page) => {
    const col = columns(footer(read(page))).filter((c) => c.includes('href="/how-it-works"'));
    expect(col, page).toHaveLength(1);
    const learnCol = col[0] ?? "";
    expect(hrefs(learnCol), page).toEqual(learn);
    if (/<h2>/.test(footer(read(page)))) expect(learnCol).toContain("<h2>Learn</h2>");
  });

  it("each Learn link leads to a page that exists", () => {
    for (const href of learn)
      expect(existsSync(resolve(dir, `${href.slice(1)}.html`)), href).toBe(true);
  });

  it("the home page's How it works section links the full page", () => {
    const how = /<section id="how"[\s\S]*?<\/section>/.exec(read("index.html"))?.[0] ?? "";
    expect(how).toMatch(/<a [^>]*href="\/how-it-works"[^>]*>How Levyrail works/);
  });

  it("the footer grid has a track for every column, so Learn stays on the first row on desktop", () => {
    // six columns from 1024px (home v2 footer, rule 9 8086646746)
    const desktop =
      /\n@media \(min-width: 1024px\) \{\s*footer \.f-cols \{([^}]*)\}/.exec(
        read("styles.css"),
      )?.[1] ?? "";
    expect(desktop).toMatch(/grid-template-columns:\s*repeat\(6, minmax\(0, 1fr\)\);/);
  });
});
