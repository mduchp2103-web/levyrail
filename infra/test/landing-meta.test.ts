// Title, meta description, canonical address and Open Graph / Twitter tags of every landing page
// (C6, #278). A page in sitemap.xml is indexable: one title ending " · Levyrail" (the home keeps
// "Levyrail: …"), at most 65 characters; its own description of 70 to 160 characters; a canonical
// address without extension or trailing slash (home: "/") that og:url repeats; og:title,
// og:description, og:type, the one og:image and a large Twitter card. Every other page (404,
// thanks, try-again) says noindex and has no canonical. No two pages share a title or description.
// The home's og:description is the founder's slogan, kept on purpose. What a page may say is
// checked in landing.test.ts, whose text checks skip attributes, so the words a page may not say are
// checked here again on every meta value and structured data description. A new page needs the full
// head (og:type, og:url included); a new page kept out of the sitemap must be added to the utility
// list below. Two-tenant data: N/A (static text).
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");
const pages = readdirSync(dir).filter((f) => f.endsWith(".html"));
const head = (html: string) => html.split("</head>")[0] ?? "";
const decode = (s: string) =>
  s
    .replace(/\s+/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
const all = (html: string, attr: string, key: string) =>
  [...head(html).matchAll(new RegExp(`<meta\\s+${attr}="${key}"\\s+content="([^"]*)"`, "g"))].map(
    (m) => decode(m[1] ?? ""),
  );
const one = (html: string, attr: string, key: string) => {
  const found = all(html, attr, key);
  expect(found, key).toHaveLength(1);
  return found[0] ?? "";
};
const titleOf = (html: string) => {
  const found = [...head(html).matchAll(/<title>([^<]*)<\/title>/g)].map((m) => decode(m[1] ?? ""));
  expect(found, "title").toHaveLength(1);
  return found[0] ?? "";
};
const canonicals = (html: string) =>
  [...head(html).matchAll(/<link\s+rel="canonical"\s+href="([^"]*)"/g)].map((m) => m[1] ?? "");

const sitemap = [...read("sitemap.xml").matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1] ?? "");
const urlOf = (page: string) =>
  `https://levyrail.com/${page === "index.html" ? "" : page.replace(/\.html$/, "")}`;
const indexable = pages.filter((p) => sitemap.includes(urlOf(p)));
const utility = pages.filter((p) => !indexable.includes(p));

describe("landing meta tags", () => {
  it("every sitemap address has a page whose canonical is that address", () => {
    expect(sitemap.length).toBeGreaterThan(0);
    for (const url of sitemap) {
      const page = pages.find((p) => urlOf(p) === url);
      expect(page, url).toBeDefined();
      if (page) expect(canonicals(read(page)), url).toEqual([url]);
    }
  });

  it("the pages left out of the sitemap are the utility pages", () => {
    expect(utility.sort()).toEqual([
      "404.html",
      "bot.html",
      "check.html",
      "thanks.html",
      "try-again.html",
    ]);
  });

  it.each(indexable)("%s: title, description, canonical, Open Graph and Twitter card", (page) => {
    const html = read(page);
    const title = titleOf(html);
    if (page === "index.html") expect(title).toMatch(/^Levyrail: /);
    else expect(title).toMatch(/\S · Levyrail$/);
    expect(title.length).toBeLessThanOrEqual(65);
    const desc = one(html, "name", "description");
    expect(desc.length).toBeGreaterThanOrEqual(70);
    expect(desc.length).toBeLessThanOrEqual(160);
    const url = urlOf(page);
    expect(url).toMatch(/^https:\/\/levyrail\.com\/(|[a-z0-9-]+)$/);
    expect(canonicals(html)).toEqual([url]);
    expect(one(html, "property", "og:url")).toBe(url);
    expect(one(html, "property", "og:title")).toBe(title);
    const ogDesc = one(html, "property", "og:description");
    if (page === "index.html")
      expect(ogDesc).toBe(
        "Re-checked at the source where it can be. One receipt per action, ready to show your client.",
      );
    else expect(ogDesc).toBe(desc);
    expect(["website", "article"]).toContain(one(html, "property", "og:type"));
    expect(one(html, "property", "og:image")).toBe("https://levyrail.com/og.png");
    expect(one(html, "name", "twitter:card")).toBe("summary_large_image");
    expect(head(html)).not.toMatch(/<meta[^>]*name="robots"/);
  });

  it.each(utility)("%s: noindex, no canonical, still a title and a preview", (page) => {
    const html = read(page);
    expect(one(html, "name", "robots")).toBe("noindex");
    expect(head(html)).not.toMatch(/<link[^>]*rel="canonical"/);
    expect(head(html)).not.toMatch(/<meta[^>]*property="og:url"/);
    expect(titleOf(html)).toMatch(/\S · Levyrail$/);
    expect(one(html, "name", "description").length).toBeGreaterThan(0);
    expect(one(html, "property", "og:image")).toBe("https://levyrail.com/og.png");
  });

  it("no two pages share a title or a description", () => {
    const titles = pages.map((p) => titleOf(read(p)));
    const descs = pages.map((p) => one(read(p), "name", "description"));
    expect(new Set(titles).size).toBe(pages.length);
    expect(new Set(descs).size).toBe(pages.length);
  });

  it("titles and descriptions claim nothing the pages may not say", () => {
    for (const page of pages) {
      const html = read(page);
      const all = [
        titleOf(html),
        ...[...head(html).matchAll(/<meta[^>]*content="([^"]*)"/g)].map((m) => decode(m[1] ?? "")),
        ...[...head(html).matchAll(/"description": "([^"]*)"/g)].map((m) => m[1] ?? ""),
      ].join(" ");
      // connect-*.html may name the agent each page explains, as plain text (ops #1 7750312832)
      const said = /^connect-[a-z0-9-]+\.html$/.test(page)
        ? all.replace(/\b(Claude|Codex|ChatGPT|Copilot)\b/gi, "")
        : all;
      expect(said, page).not.toMatch(
        /read-only|Slack|Telegram|white-label|\$\s?\d|USD|€\s?\d|\d\s?%|per month|\/month|customers? (love|trust)|\d+\+? (teams|companies|customers)/i,
      );
      expect(said, page).not.toMatch(
        /LangSmith|Langfuse|Helicone|HumanLayer|Datadog|Arize|Claude|Codex|ChatGPT|\b(tax|invoices?|compliant|compliance|certified)\b|no code needed/i,
      );
    }
  });
});
