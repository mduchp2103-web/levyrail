// Every landing header carries "Sign in" (the app's front door, exactly https://app.levyrail.com/)
// and "Sign up" (/sign-up). Until launch /sign-up says accounts open in January 2027 and sends the
// reader to /early-access; at launch that page is the one switch point, so the header never
// changes again. The app address appears nowhere else on the site.
// Two-tenant data: N/A (static text).
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");
const pages = readdirSync(dir).filter((f) => f.endsWith(".html"));
const header = (html: string) => /<header[\s>][\s\S]*?<\/header>/.exec(html)?.[0] ?? "";
const SIGN_IN = '<a class="top-link" href="https://app.levyrail.com/">Sign in</a>';
const SIGN_UP = '<a class="top-link" href="/sign-up">Sign up</a>';

describe("landing header: Sign in and Sign up", () => {
  it("every page has a header", () => {
    expect(pages.length).toBeGreaterThan(0);
    for (const page of pages) expect(header(read(page)), page).not.toBe("");
  });

  it.each(pages)(
    "%s: header links Sign in to the app and Sign up to /sign-up, in that order",
    (page) => {
      const h = header(read(page));
      const links = [...h.matchAll(/<a\b[^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>/g)];
      expect(links.filter((m) => m[2] === "Sign in").map((m) => m[1])).toEqual([
        "https://app.levyrail.com/",
      ]);
      expect(links.filter((m) => m[2] === "Sign up").map((m) => m[1])).toEqual(["/sign-up"]);
      expect(h.indexOf(SIGN_IN), page).toBeGreaterThan(-1);
      expect(h.indexOf(SIGN_UP), page).toBeGreaterThan(h.indexOf(SIGN_IN));
      const cta = h.indexOf('href="/early-access"');
      if (cta !== -1) expect(cta, page).toBeGreaterThan(h.indexOf(SIGN_UP));
    },
  );

  it("the app address appears only in those Sign in links, nowhere else on any page", () => {
    for (const page of pages) {
      const html = read(page);
      const rest = html.replace(SIGN_IN, "");
      expect(html.split(SIGN_IN).length - 1, page).toBe(1);
      expect(rest, page).not.toMatch(/app\.levyrail\.com/);
    }
    for (const file of readdirSync(dir).filter((f) => !f.endsWith(".html") && !f.endsWith(".png")))
      expect(read(file), file).not.toMatch(/app\.levyrail\.com/);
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
