import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The short name a phone shows for a page saved to its home screen (a carried nit, #278
 * 7667927629 item 3): landing.test.ts checks that each page names it and that the Apple title is
 * there once; this checks the other meta is there once too, so a second, different one added
 * later cannot win on a browser that reads the last.
 */
const dir = resolve(import.meta.dirname, "../landing/public");
const pages = readdirSync(dir).filter((f) => f.endsWith(".html"));

describe("landing pages: one home-screen name", () => {
  it("has pages to check", () => {
    expect(pages.length).toBeGreaterThan(1);
  });

  it.each(pages)("%s: one application-name meta", (page) => {
    const html = readFileSync(resolve(dir, page), "utf8");
    expect(html.match(/<meta name="application-name"/g)).toHaveLength(1);
  });
});
