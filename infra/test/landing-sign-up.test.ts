import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * "Sign up" in the header of every landing page, with one switch point for launch: every page
 * links to /sign-up, and only sign-up.html says where sign-up leads. Until launch (January 2027)
 * it leads to the early access form; at launch, editing sign-up.html alone turns it into account
 * creation. Nobody is sent to app.levyrail.com before the debut (landing.test.ts).
 */
const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");
const pages = readdirSync(dir).filter((f) => f.endsWith(".html"));
const SWITCH = "sign-up.html";

const noComments = (html: string) => html.replace(/<!--[\s\S]*?-->/g, " ");
const header = (html: string) =>
  /<header class="top">[\s\S]*?<\/header>/.exec(noComments(html))?.[0] ?? "";
const main = (html: string) => /<main[\s>][\s\S]*?<\/main>/.exec(noComments(html))?.[0] ?? "";
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
/** Every <a> as its href and visible name. */
const links = (html: string) =>
  [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/g)].map((m) => ({
    href: /\shref="([^"]*)"/.exec(m[1] ?? "")?.[1] ?? "",
    name: text(m[2] ?? ""),
  }));

describe("landing pages: sign up", () => {
  it("has the switch page and pages to check", () => {
    expect(existsSync(resolve(dir, SWITCH))).toBe(true);
    expect(pages.length).toBeGreaterThan(1);
  });

  it.each(pages)('%s: the header has exactly one "Sign up" link, to /sign-up', (page) => {
    const head = links(header(read(page)));
    expect(head.filter((l) => l.href === "/sign-up")).toEqual([
      { href: "/sign-up", name: "Sign up" },
    ]);
    expect(head.filter((l) => /sign\s*-?\s*up/i.test(l.name))).toHaveLength(1);
  });

  it.each(pages.filter((p) => p !== SWITCH))(
    "%s: says nowhere where sign-up leads; it only links /sign-up",
    (page) => {
      const html = noComments(read(page));
      for (const l of links(html))
        if (/sign\s*-?\s*up|create (an |your )?account|register/i.test(l.name))
          expect(l.href, `${page}: ${l.name}`).toBe("/sign-up");
      // the one link to /sign-up is the header's
      expect(links(html).filter((l) => l.href === "/sign-up")).toHaveLength(1);
    },
  );

  it("sign-up.html leads to the early access form until launch, and says when accounts open", () => {
    const body = main(read(SWITCH));
    expect(links(body)).toContainEqual({ href: "/early-access", name: "Get early access" });
    expect(text(body)).toContain("January 2027");
    expect(read(SWITCH)).toContain('<link rel="canonical" href="https://levyrail.com/sign-up" />');
    // Its own header link is its only link to itself, and it sends nobody to the app yet.
    expect(links(noComments(read(SWITCH))).filter((l) => l.href === "/sign-up")).toHaveLength(1);
    expect(noComments(read(SWITCH))).not.toMatch(/app\.levyrail\.com/);
  });

  it("only the home header (nav and two buttons) drops the wordmark on the smallest phones", () => {
    const css = read("styles.css").replace(/\/\*[\s\S]*?\*\//g, "");
    const small = css.slice(css.indexOf("@media (max-width: 360px)"));
    expect(small).toMatch(
      /^@media \(max-width: 360px\) \{\s*\.top:has\(\.nav\) \.brand \{[^}]*font-size: 0/,
    );
    expect(css).not.toMatch(/(^|\})\s*\.top \.brand \{[^}]*font-size: 0/);
  });

  it.each(pages)("%s: no header link to app.levyrail.com", (page) => {
    expect(header(read(page))).not.toMatch(/app\.levyrail\.com/);
  });

  it.todo(
    "Sign in link to app.levyrail.com — waits for the maintainer's decision on linking the app before the debut",
  );
});
