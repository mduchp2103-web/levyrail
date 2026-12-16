// Every landing header carries "Sign up" (/sign-up), before "Get early access" where both appear
// (ops #1 7748984144). Until launch /sign-up says accounts open in January 2027 and sends the
// reader to /early-access; at launch that page is the one switch point, so the header never changes
// again. "Sign in" (the app address) follows in its own PR after a rule 9 OK.
// Two-tenant data: N/A (static text).
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");
const pages = readdirSync(dir).filter((f) => f.endsWith(".html"));
const header = (html: string) => /<header[\s>][\s\S]*?<\/header>/.exec(html)?.[0] ?? "";
const SIGN_UP = '<a class="top-link" href="/sign-up">Sign up</a>';

describe("landing header: Sign up", () => {
  it("every page has a header", () => {
    expect(pages.length).toBeGreaterThan(0);
    for (const page of pages) expect(header(read(page)), page).not.toBe("");
  });

  it.each(pages)("%s: the header links Sign up to /sign-up, before Get early access", (page) => {
    const h = header(read(page));
    const links = [...h.matchAll(/<a\b[^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>/g)];
    expect(links.filter((m) => m[2] === "Sign up").map((m) => m[1])).toEqual(["/sign-up"]);
    expect(h.indexOf(SIGN_UP), page).toBeGreaterThan(-1);
    const cta = h.indexOf('href="/early-access"');
    if (cta !== -1) expect(cta, page).toBeGreaterThan(h.indexOf(SIGN_UP));
  });

  it("/sign-up says accounts open in January 2027 and links /early-access as the way in now", () => {
    const html = read("sign-up.html");
    const main = /<main[\s>][\s\S]*?<\/main>/.exec(html)?.[0] ?? "";
    expect(main).toContain("Levyrail opens in January 2027");
    expect(main).toContain('href="/early-access"');
    expect(main).not.toMatch(/app\.levyrail\.com/);
    expect(read("sitemap.xml")).toContain("<loc>https://levyrail.com/sign-up</loc>");
  });
});
