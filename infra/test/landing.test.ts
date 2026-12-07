// The landing page (infra/landing/public): static files only, under the CSP that render.yaml gives it
// (no script, no external resource, no form). What the page may say is fixed by the founder's answers on
// issue #278 (7 Dec 2026): the slogan, the contact address, the footer, "free during launch, 100
// actions per day", the retention sentence verbatim, "self-reported". What it may not say is fixed by
// CLAUDE.md rule 10 (no tax, invoice or compliance claim; no customer funds) and by the founder (no paid
// price on the page before he says so). Two-tenant data: N/A (static text).
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");
const pages = readdirSync(dir).filter((f) => f.endsWith(".html"));
const text = (html: string) =>
  html
    .replace(/<(script|style)[\s\S]*?<\/\1>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

describe("landing pages", () => {
  it("has the home page and the privacy page", () => {
    expect(pages).toEqual(expect.arrayContaining(["index.html", "privacy.html"]));
  });

  it.each(pages)(
    "%s: language, viewport, title, one h1, no script, no form, no external resource",
    (page) => {
      const html = read(page);
      expect(html).toMatch(/<html lang="en">/);
      expect(html).toMatch(/<meta name="viewport" content="width=device-width, initial-scale=1"/);
      expect(html).toMatch(/<title>[^<]{3,}<\/title>/);
      expect(html.match(/<h1[ >]/g)).toHaveLength(1);
      expect(html).not.toMatch(/<script|<form|<iframe|<object|<embed|\sstyle=|\son[a-z]+=/i);
      // The CSP is default-src 'self': every src, href and srcset stays on this site, or is a link out.
      for (const m of html.matchAll(/(?:src|href|srcset)\s*=\s*["']?([^\s"'>]+)/gi)) {
        const url = m[1] ?? "";
        if (/^(https:\/\/app\.levyrail\.com\/?|mailto:dev@levyrail\.com)$/.test(url)) continue;
        expect(url, `${page}: ${url}`).toMatch(
          /^(\/(?!\/)|#|[a-z0-9-]+\.(html|css|svg)(#[a-z-]+)?$)/,
        );
      }
      expect(html).not.toMatch(/url\(\s*['"]?https?:/i);
    },
  );

  it("the stylesheet loads nothing from outside, and the link checker would notice if it did", () => {
    const css = read("styles.css");
    expect(css).not.toMatch(/@import|url\(\s*['"]?(https?:)?\/\//i);
    const bad = (html: string) =>
      [...html.matchAll(/(?:src|href|srcset)\s*=\s*["']?([^\s"'>]+)/gi)].some(
        (m) => !/^(\/(?!\/)|#|[a-z0-9-]+\.(html|css|svg)(#[a-z-]+)?$)/.test(m[1] ?? ""),
      );
    expect(bad('<link href="//cdn.evil.com/x.css">')).toBe(true);
    expect(bad("<img src='https://evil.example/a.png'>")).toBe(true);
    expect(bad("<img srcset=https://evil.example/a.png 2x>")).toBe(true);
    expect(bad('<a href="privacy.html#kept">')).toBe(false);
  });

  it("every mailto is the one address", () => {
    for (const page of pages)
      for (const m of read(page).matchAll(/mailto:([^"'\s>]+)/g))
        expect(m[1], page).toBe("dev@levyrail.com");
  });

  it("every local link points at a file or an anchor that exists", () => {
    for (const page of pages) {
      const html = read(page);
      for (const m of html.matchAll(/href="([a-z0-9-]+\.(?:html|css|svg))?(#[a-z-]+)?"/g)) {
        if (m[1] !== undefined)
          expect(existsSync(resolve(dir, m[1])), `${page}: ${m[1]}`).toBe(true);
        if (m[2] !== undefined && m[1] === undefined)
          expect(html, `${page}: ${m[2]}`).toContain(`id="${m[2].slice(1)}"`);
      }
    }
  });

  it("the home page carries the founder's slogan and the one contact address, and the footer", () => {
    const t = text(read("index.html"));
    expect(t).toContain("Trust your agents. Verify their work.");
    expect(t).toContain("Approve before. Verify after.");
    expect(t).toContain("Duc — Warsaw, Poland");
    expect(read("index.html")).toContain('href="mailto:dev@levyrail.com"');
    for (const page of pages) {
      const addresses = [...text(read(page)).matchAll(/[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+/g)].map(
        (m) => m[0],
      );
      expect(new Set(addresses), page).toEqual(new Set(["dev@levyrail.com"]));
    }
  });

  it("says what the debut is: free during launch, 100 actions a day, self-reported until checked", () => {
    const t = text(read("index.html"));
    expect(t).toMatch(/Free during launch/);
    expect(t).toMatch(/100 actions per day/);
    expect(t).toMatch(/self-reported/i);
    expect(t).toMatch(/independent read/i);
  });

  it("does not present what is still being built as available: no-code connect, client reports, SDK and MCP", () => {
    const t = text(read("index.html"));
    expect(t).toMatch(/being built for launch/i);
    expect(t).not.toMatch(/you copy one prompt/i);
    expect(t).not.toMatch(/show each client what was done/i);
    expect(t).toMatch(/at launch/i);
  });

  it("the privacy page describes only what works today: e-mail sign-in, no provider accounts yet", () => {
    const t = text(read("privacy.html"));
    expect(t).not.toMatch(/Google|GitHub|Apple/);
    expect(t).toMatch(/one-time link/i);
    expect(t).not.toMatch(/the receipt says so/i);
  });

  it("has a skip link, a table caption and declares both colour schemes", () => {
    const html = read("index.html");
    expect(html).toContain('<meta name="color-scheme" content="light dark"');
    expect(html).toMatch(/<a class="skip" href="#main">/);
    expect(html).toMatch(/<main id="main">/);
    expect(html).toMatch(/<caption>[^<]*Example receipt/);
  });

  it("names no paid price and no percentage before the founder says so", () => {
    for (const page of pages) {
      const t = text(read(page));
      expect(t, page).not.toMatch(/\$\s?\d|USD|€\s?\d|\d\s?%|per month|\/month|per client/i);
    }
  });

  it("makes no tax, invoice or compliance claim and holds no funds (hard rule 10)", () => {
    for (const page of pages) {
      const t = text(read(page));
      expect(t, page).not.toMatch(
        /\b(compliant|compliance[- ]ready|tax advice|certified|guarantee[sd]?|audit-proof|SOC ?2|ISO ?27001)\b/i,
      );
    }
    expect(text(read("index.html"))).toMatch(
      /does not hold customer funds and makes no tax, invoice or compliance claim/i,
    );
  });

  it("the example receipt is labelled as an example and shows sample data only", () => {
    const html = read("index.html");
    expect(html).toMatch(/Example receipt/);
    expect(html).toMatch(/sample data/i);
    expect(html).not.toMatch(/lr_(live|test)_/);
  });

  it("the privacy page states the retention rule verbatim", () => {
    const t = text(read("privacy.html"));
    expect(t).toContain("Sessions and the sign-in log are kept for 90 days");
    expect(t).toMatch(/Receipts and the ledger are kept under the ledger rules/);
    expect(t).toContain("dev@levyrail.com");
  });
});
