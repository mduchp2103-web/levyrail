// /how-i-built-levyrail: the founder's post on levyrail.com (C6, #278 7580618930 item 4). It has a
// byline that points to the founder on /about, and an Article whose author is that same Person (@id).
// It says only what is true at launch: no placeholder numbers in the text, no "any change
// invalidates the approval" for customers (delegated mode: a change is a new proposal), and the
// demo-only parts (Levyrail making the call, reading WordPress back) are said to be the demo.
// Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const html = readFileSync(
  resolve(import.meta.dirname, "../landing/public/how-i-built-levyrail.html"),
  "utf8",
);
const text = html
  .replace(/<script[\s\S]*?<\/script>/g, " ")
  .replace(/<!--[\s\S]*?-->/g, " ")
  .replace(/<[^>]+>/g, " ")
  .replace(/&#x27;|&#39;/g, "'")
  .replace(/&amp;/g, "&")
  .replace(/\s+/g, " ");
const ld = JSON.parse(
  /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "{}",
) as { "@graph": Record<string, unknown>[] };
const article = ld["@graph"].find((n) => n["@type"] === "Article") ?? {};

describe("/how-i-built-levyrail", () => {
  it("is an Article by the founder on /about, published by Levyrail", () => {
    expect(article).toMatchObject({
      headline: "How I built Levyrail",
      inLanguage: "en",
      mainEntityOfPage: { "@id": "https://levyrail.com/how-i-built-levyrail" },
      author: { "@id": "https://levyrail.com/about#founder" },
      publisher: { "@id": "https://levyrail.com/#org" },
    });
    expect(JSON.stringify(ld)).not.toMatch(/"sameAs"/);
  });

  it("carries a visible byline that links the founder", () => {
    expect(html).toMatch(
      /<p class="byline">\s*By <a href="\/about#founder">Duc Do \(Đỗ Minh Đức\), founder of Levyrail<\/a>/,
    );
    expect(text).toContain("By Duc Do (Đỗ Minh Đức), founder of Levyrail");
  });

  it("shows no placeholder number before the freeze week", () => {
    expect(text).not.toMatch(/\[N\]|\[W\]/);
    expect(html).toContain("[W] weeks"); // the hidden reminder
  });

  it("does not say any change invalidates a customer's approval, and marks the demo as the demo", () => {
    expect(text).not.toMatch(/approval becomes INVALIDATED|changes before dispatch/i);
    expect(text).toContain("A change is a new proposal, and it needs a new approval.");
    expect(text).toContain("In the WordPress demo, Levyrail makes the call itself.");
    expect(text).toContain(
      "Levyrail never lets an action whose outcome is unknown run again on its own.",
    );
    expect(text).toContain(
      "More approval channels, Google and GitHub sign-in, and SDK packages on npm and PyPI are not live yet.",
    );
  });
});
