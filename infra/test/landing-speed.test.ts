// The site should feel instant (ops #5 8096354306): no empty frame between pages, prerender of the
// pages a visitor is about to open, no smooth roll to a section, and the marks of /integrations
// asked for with the page. Static files, so the two-tenant rule is N/A.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");
const css = read("styles.css");
type Rule = { where?: { and?: unknown[] }; eagerness?: string; urls?: string[] };
const rules = JSON.parse(read("speculation.json")) as Record<string, Rule[]>;

describe("moving between pages", () => {
  it("keeps the old page in place while the new one fades in within 120ms", () => {
    expect(css).toMatch(/::view-transition-old\(root\) \{\s*animation: none;\s*\}/);
    const fadeIn = /::view-transition-new\(root\) \{\s*animation: lr-vt-in var\((--[\w-]+)\)/.exec(
      css,
    );
    expect(fadeIn?.[1]).toBe("--lr-duration-instant");
    expect(read("tokens.css")).toMatch(/--lr-duration-instant: 80ms;/);
    expect(css).not.toMatch(/lr-vt-out/);
    expect(css).toMatch(/@keyframes lr-vt-in \{\s*from \{\s*opacity: 0;\s*\}\s*\}/);
  });

  it("jumps to a section at once: no smooth scroll anywhere", () => {
    expect(css).not.toMatch(/scroll-behavior:\s*smooth/);
  });
});

describe("prerender of the pages a visitor is about to open", () => {
  it("prerenders header, footer and docs menu links at moderate eagerness, with the exclusions", () => {
    expect(Object.keys(rules).sort()).toEqual(["prefetch", "prerender"]);
    expect(rules.prerender).toHaveLength(1);
    const [rule] = rules.prerender ?? [];
    expect(rule?.eagerness).toBe("moderate");
    expect(rule?.urls).toBeUndefined();
    const where = JSON.stringify(rule?.where);
    expect(where).toContain('{"selector_matches":"header a, footer a, .docs-nav a"}');
    expect(where).toContain('{"href_matches":"/*"}');
    for (const no of ["/early-access*", "/api/*", "/thanks*", "/try-again*"])
      expect(where).toContain(`{"not":{"href_matches":"${no}"}}`);
    expect(where).not.toMatch(/https?:/);
  });

  it("never shows the splash on a prerendered page", () => {
    const js = read("splash.js");
    const skip = js.slice(js.indexOf("function skip()"));
    expect(skip.indexOf("if (document.prerendering) return true;")).toBeGreaterThan(-1);
    expect(skip.indexOf("document.prerendering")).toBeLessThan(skip.indexOf("sessionStorage"));
  });
});

describe("/integrations: the marks come with the text", () => {
  it("preloads the first six marks of the cards, in their order, at high priority", () => {
    const html = read("integrations.html");
    const head = html.slice(0, html.indexOf("</head>"));
    const pre = [
      ...head.matchAll(/<link rel="preload" as="image" href="([^"]+)" fetchpriority="high" \/>/g),
    ].map((m) => m[1]);
    const cards = html.slice(html.indexOf("<!-- cards:start"), html.indexOf("<!-- cards:end"));
    const imgs = [...cards.matchAll(/<img src="(\/[^"]+)"/g)].map((m) => m[1]);
    expect(pre).toEqual(imgs.slice(0, 6));
    expect(html).not.toMatch(/loading="lazy"/);
  });
});

describe("the change itself is short, and the strip's toggle never covers it", () => {
  it("the root group ends with the 80ms fade, not the browser's 250ms default (C12 8134181053)", () => {
    expect(css).toMatch(
      /::view-transition-group\(root\) \{\s*animation-duration: var\(--lr-duration-instant\);\s*\}/,
    );
  });

  it("on the home page 'See all' sits under the strip, and the strip leaves room for a focus ring (R6-12i)", () => {
    expect(css).toMatch(
      /#works-with \.strip-all-d summary \{\s*position: static;\s*display: flex;\s*width: fit-content;\s*margin-inline-start: auto;\s*\}/,
    );
    expect(css).toMatch(/#works-with \.strip-view \{\s*padding-block: 4px;\s*\}/);
  });
});
