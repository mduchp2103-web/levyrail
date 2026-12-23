// Until launch the landing header has one call to action, "Get early access" (ops #4 8002740471):
// no page links /sign-up, and /sign-up answers with a temporary redirect to /early-access because
// the address comes back at launch. /early-access itself has no button in its header.
// Two-tenant data: N/A (static text).
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");
const pages = readdirSync(dir).filter((f) => f.endsWith(".html"));
const header = (html: string) => /<header[\s>][\s\S]*?<\/header>/.exec(html)?.[0] ?? "";
const CTA = '<a class="btn btn-p btn-sm" href="/early-access">Get early access</a>';

describe("landing header: one call to action until launch", () => {
  it.each(pages)("%s: no link to /sign-up, and one Get early access in the header", (page) => {
    const html = read(page);
    expect(html).not.toMatch(/href="\/sign-up/);
    expect(html).not.toMatch(/>\s*Sign up\s*</);
    const h = header(html);
    expect(h, page).not.toBe("");
    const links = [...h.matchAll(/<a\b[^>]*href="([^"]*)"/g)].map((m) => m[1]);
    const expected = page === "early-access.html" ? 0 : 1;
    expect(h.split(CTA).length - 1, page).toBe(expected);
    expect(
      links.filter((l) => l === "/early-access"),
      page,
    ).toHaveLength(expected);
  });

  it("/sign-up is a 302 to /early-access, and the page and its sitemap entry are gone", () => {
    const rules = read("_redirects")
      .split("\n")
      .filter((l) => l.trim() && !l.startsWith("#"))
      .map((l) => l.trim().split(/\s+/));
    expect(rules).toContainEqual(["/sign-up", "/early-access", "302"]);
    expect(rules).toContainEqual(["/sign-up.html", "/early-access", "302"]);
    expect(existsSync(resolve(dir, "sign-up.html"))).toBe(false);
    expect(read("sitemap.xml")).not.toContain("/sign-up");
  });

  it("on a phone the header keeps the logo's name (no rule hides it)", () => {
    expect(read("styles.css")).not.toMatch(/\.brand\s*\{\s*font-size:\s*0/);
  });
});
