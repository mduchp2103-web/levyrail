// From the day receipt signing (ADR-018a) runs on production, Levyrail holds a receipt-signing key
// and signs receipts, so "holds no keys" and "signs nothing" are no longer true. It never holds a
// wallet key and never signs a payment (docs/api-spec-v1.md §4.14), so the landing says that
// instead (C9 7775584130). This pins it on every page: the body, the title, every meta tag and the
// JSON-LD. Two-tenant data: N/A (static text).
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const pages = readdirSync(dir, { recursive: true, encoding: "utf8" })
  .filter((f) => f.endsWith(".html"))
  .sort();
// the whole file with whitespace folded (meta content and JSON-LD included), and the same file with
// tags removed, so a phrase split by inline markup is caught too
const fold = (s: string): string =>
  s
    .replace(/&amp;/g, "&")
    .replace(/&#x27;/g, "'")
    .replace(/&nbsp;|\u00a0/g, " ")
    .replace(/\s+/g, " ");
const views = (html: string): string[] => [fold(html), fold(html.replace(/<[^>]+>/g, " "))];

const STALE = [/\bholds? no keys?\b/i, /\bsigns? nothing\b/i];

describe("no landing page says Levyrail holds no keys or signs nothing", () => {
  it("finds the pages", () => {
    expect(pages.length).toBeGreaterThan(30);
    expect(pages).toContain("what-is-x402.html");
    expect(pages).toContain("ai-agent-spending-limits.html");
  });

  it.each(pages)("%s", (page) => {
    for (const t of views(readFileSync(resolve(dir, page), "utf8")))
      for (const re of STALE) expect(t).not.toMatch(re);
  });

  it("the spending limits page says wallet keys in its title and descriptions too", () => {
    const html = readFileSync(resolve(dir, "ai-agent-spending-limits.html"), "utf8");
    const descriptions = [
      ...html.matchAll(/<meta[^>]+name="description"[^>]+content="([^"]*)"/g),
      ...html.matchAll(/<meta[^>]+property="og:description"[^>]+content="([^"]*)"/g),
      ...html.matchAll(/"description": "([^"]*)"/g),
    ].map((m) => m[1]);
    expect(descriptions.length).toBeGreaterThanOrEqual(3);
    for (const d of descriptions) expect(d).toContain("Levyrail holds no wallet keys and no funds");
  });
});
