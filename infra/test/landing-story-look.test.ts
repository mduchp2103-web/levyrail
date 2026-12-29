// The landing's story, the look part (ops #5 8137095805 rows 4, 5 and 7; approved in 8146392239
// point 4, row 5 option A): Verify comes before Control, the chat ends on a checked result, and
// the footer lists the checks before the rules. Static files: two-tenant N/A.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const pub = resolve(import.meta.dirname, "../landing/public");
const html = readFileSync(resolve(pub, "index.html"), "utf8");
const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("the landing's story: the look", () => {
  it("puts 02 Verify before 03 Control", () => {
    const demo = html.indexOf('<section id="demo"');
    const how = html.indexOf('<section id="how"');
    expect(demo).toBeGreaterThan(-1);
    expect(how).toBeGreaterThan(demo);
    expect(html).toContain('<p class="eyebrow"><span class="sec-n">02</span> · Verify</p>');
    expect(html).toContain('<p class="eyebrow"><span class="sec-n">03</span> · Control</p>');
    expect(html).toContain('<h2 id="demo-h">Levyrail checks the source.</h2>');
  });

  it("ends the install chat on a checked result, not on an approval", () => {
    const log = text(/<ol class="ch-log"[\s\S]*?<\/ol>/.exec(html)?.[0] ?? "");
    expect(log).toContain("I made a test page and asked Levyrail to check it: VERIFIED.");
    expect(log).toContain("You open the receipt");
    expect(log).toContain("Read at the source. Verified. Signed.");
    expect(log).not.toMatch(/Approved by you|You said yes/);
    // The button the person presses is the receipt, not an approval (C7 8156048529 nit 2).
    expect(html).toContain('<span class="ch-btn lp-a" aria-hidden="true">Open receipt</span');
  });

  it("sends the header's How it works to 02 Verify (C12 8147656090)", () => {
    const nav = /<nav class="nav"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "";
    expect(nav).toContain('<a href="#demo">How it works</a>');
    expect(nav).not.toContain('href="#how"');
  });

  it("prints the same link in every other page's header, from the generator (C7 8156048529 nit 1)", () => {
    const gen = readFileSync(resolve(pub, "../data/render-header.py"), "utf8");
    expect(gen).toContain('("/#demo", "How it works")');
    expect(gen).not.toContain('("/#how", "How it works")');
    for (const page of ["docs.html", "faq.html", "integrations.html", "early-access.html"]) {
      const head = /<header class="top">[\s\S]*?<\/header>/.exec(
        readFileSync(resolve(pub, page), "utf8"),
      )?.[0];
      expect(head, page).toContain('<a href="/#demo">How it works</a>');
      expect(head, page).not.toContain('href="/#how"');
    }
  });

  it("lists the checks before the rules in the footer", () => {
    const foot = /<footer[\s\S]*?<\/footer>/.exec(html)?.[0] ?? "";
    const order = ["/#connect", "/#demo", "/#receipt", "/#proof", "/#how"].map((h) =>
      foot.indexOf(`href="${h}"`),
    );
    expect(order.every((i) => i > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});
