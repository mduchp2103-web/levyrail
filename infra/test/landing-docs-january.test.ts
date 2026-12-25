import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Two docs pages for the January features (ops #4 8052287578, C6's list): verify-only receipts
// (ADR-032) and confirmations with the evidence pack (ADR-034). They are reachable from every docs
// page, listed in the sitemap, and promise no re-check at 7 or 30 days, which comes after the debut
// (ops #4 8047962311).
const dir = resolve(__dirname, "../landing/public");
const read = (f: string) => readFileSync(resolve(dir, f), "utf8");
const text = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");

const NEW = ["docs-verify-only", "docs-evidence-pack"];
const DOCS = [
  "docs",
  "docs-quickstart",
  "docs-mcp",
  "docs-python",
  "docs-api",
  "docs-receipts",
  ...NEW,
];

describe("docs pages for verify-only receipts, confirmations and the evidence pack", () => {
  it.each(NEW)("%s: one h1, its own canonical, in the sitemap", (page) => {
    const html = read(`${page}.html`);
    expect(html.match(/<h1[\s>]/g)?.length).toBe(1);
    expect(html).toContain(`<link rel="canonical" href="https://levyrail.com/${page}" />`);
    expect(read("sitemap.xml")).toContain(`<loc>https://levyrail.com/${page}</loc>`);
  });

  it.each(DOCS)("%s: the docs list and the phone menu both link the two new pages", (page) => {
    const nav =
      /<nav class="docs-nav"[^>]*>([\s\S]*?)<\/nav>/.exec(read(`${page}.html`))?.[1] ?? "";
    const list = /<ul class="docs-nav-list">([\s\S]*?)<\/ul>/.exec(nav)?.[1] ?? "";
    const menu = /<details class="docs-menu">([\s\S]*?)<\/details>/.exec(nav)?.[1] ?? "";
    for (const p of NEW) {
      expect(list, `${page} list`).toContain(`href="/${p}"`);
      expect(menu, `${page} menu`).toContain(`href="/${p}"`);
    }
  });

  it.each(NEW)("%s: no re-check at 7 or 30 days, and no word the site may not use", (page) => {
    const t = text(read(`${page}.html`));
    // "seven days" is fine (how far back `since` may go, how long a link works); a re-check is not.
    expect(t).not.toMatch(/re-?check|\b(30|thirty) days\b|\b(7|seven) and (30|thirty)\b/i);
    expect(t).not.toMatch(/\b(certified|compliant|legally binding|qualified|official|partner)\b/i);
  });
});
