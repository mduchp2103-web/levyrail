// "Read more" lists stay short and add something (ops #4 8002895123): 3 or 4 links on the page's
// own topic, none that the footer just below already has, none already linked above in the page,
// no repeat and no self-link. Every page in the sitemap but the company pages stays linked from
// the text of another page, so none is orphaned for search. One footer, with its three headings,
// on every page. Two-tenant data: N/A (static text).
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");
const pages = readdirSync(dir).filter((f) => f.endsWith(".html"));
const part = (html: string, tag: string) =>
  new RegExp(`<${tag}[\\s>][\\s\\S]*?</${tag}>`).exec(html)?.[0] ?? "";
const hrefs = (html: string) => [...html.matchAll(/href="(\/[^"#]*)/g)].map((m) => m[1] ?? "");
const withMore = pages.filter((p) => read(p).includes('id="more"'));

describe("Read more lists", () => {
  it("covers the twenty content pages that have one", () => {
    expect(withMore).toHaveLength(20);
  });

  it.each(withMore)("%s: 3 or 4 links, none in the footer or above, no repeat", (page) => {
    const html = read(page);
    const main = part(html, "main");
    const at = main.indexOf('id="more"');
    const list = /id="more"[\s\S]*?<\/ul>/.exec(main)?.[0] ?? "";
    const links = hrefs(list);
    expect(links.length, page).toBeGreaterThanOrEqual(3);
    expect(links.length, page).toBeLessThanOrEqual(4);
    expect(new Set(links).size, page).toBe(links.length);
    const footer = new Set(hrefs(part(html, "footer")));
    const above = new Set(hrefs(main.slice(0, at)));
    for (const l of links) {
      expect(footer.has(l), `${page} → ${l} is in the footer`).toBe(false);
      expect(above.has(l), `${page} → ${l} is linked above`).toBe(false);
      expect(l, page).not.toBe(`/${page.replace(/\.html$/, "")}`);
      expect(pages, `${page} → ${l}`).toContain(`${l.slice(1)}.html`);
    }
  });

  it("every page in the sitemap but the company pages is linked from another page's text", () => {
    const company = ["security", "privacy", "terms", "status", "contact"];
    const sitemap = [
      ...read("sitemap.xml").matchAll(/<loc>https:\/\/levyrail\.com\/([^<]*)<\/loc>/g),
    ]
      .map((m) => m[1] || "index")
      .filter((s) => s !== "index" && !company.includes(s));
    for (const slug of sitemap) {
      const from = pages.filter(
        (p) => p !== `${slug}.html` && hrefs(part(read(p), "main")).includes(`/${slug}`),
      );
      expect(from.length, `/${slug}`).toBeGreaterThanOrEqual(1);
    }
  });
});

describe("one footer", () => {
  it("every page has the home page's footer, with Product, Company and Learn", () => {
    const home = part(read("index.html"), "footer").replace(/href="#/g, 'href="/#');
    for (const h of ["Product", "Company", "Learn"]) expect(home).toContain(`<h2>${h}</h2>`);
    for (const p of pages.filter((p) => p !== "index.html"))
      expect(part(read(p), "footer"), p).toBe(home);
  });
});

describe("header and lists", () => {
  const css = read("styles.css");
  it("the header is opaque", () => {
    const top = /\n\.top \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(top).toMatch(/background: var\(--bg\);/);
    expect(top).not.toMatch(/rgba/);
  });
  it("a Read more link is a block, so a wrapped link keeps its bullet on the first line", () => {
    expect(/#more \+ ul a \{([^}]*)\}/.exec(css)?.[1]).toMatch(/display: block;/);
  });
});
