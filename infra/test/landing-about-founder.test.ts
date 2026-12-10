// /about: the founder's bio and the "How Levyrail is built" section, word for word as the founder
// approved them (#278 7554222732, 7554223211), and the Person block that describes the same man.
// Until each runs on production, the page names no approval channel but the dashboard, no Google or
// GitHub sign-in and no package registry; the pull-request count stays out of the text until the
// freeze week. Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const html = readFileSync(resolve(import.meta.dirname, "../landing/public/about.html"), "utf8");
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
const person = ld["@graph"].find((n) => n["@type"] === "Person") ?? {};
const org = ld["@graph"].find((n) => n["@type"] === "Organization") ?? {};

const bio =
  "Duc Do (Đỗ Minh Đức) is a Warsaw-based founder building infrastructure for AI agents. He founded Levyrail, a control layer that requires approval before AI agents act and independently verifies what they actually did, and EuroVN (eurovn.com), an AI-run economic news and data service for Vietnamese people in the EU. He runs Levyrail as an AI-native engineering operation: six to seven coding agents from Anthropic and OpenAI working in parallel under separation of duties, independent review, adversarial testing and database-level tenant isolation. Born in Vietnam, he came to Poland as a student, supported himself through work, and is now studying at the University of Warsaw.";

describe("/about founder", () => {
  it("carries the approved bio word for word, on the element the Person @id points to", () => {
    expect(text).toContain(bio);
    expect(person["@id"]).toBe("https://levyrail.com/about#founder");
    expect(html).toMatch(/<p id="founder">/);
  });

  it("describes the founder in JSON-LD with the bio's first sentence and no address", () => {
    expect(person).toMatchObject({
      name: "Duc Do",
      alternateName: ["Đỗ Minh Đức", "Do Minh Duc", "Duc Do"],
      jobTitle: "Founder",
      description:
        "Duc Do (Đỗ Minh Đức) is a Warsaw-based founder building infrastructure for AI agents.",
      worksFor: { "@id": "https://levyrail.com/#org" },
      affiliation: { "@type": "CollegeOrUniversity", name: "University of Warsaw" },
      nationality: { "@type": "Country", name: "Vietnam" },
      homeLocation: { "@type": "Place", name: "Warsaw, Poland" },
    });
    expect(bio.startsWith(String(person.description))).toBe(true);
    // profile links: sameAs, checked in landing-founder-seo.test.ts (#278 7581809206)
    for (const k of ["address", "alumniOf", "image", "email"])
      expect(person, k).not.toHaveProperty(k);
    expect(org.founder).toEqual({ "@id": person["@id"] });
  });
});

describe("/about: How Levyrail is built", () => {
  const section = text.split("How Levyrail is built")[1]?.split("Is it hard to build")[0] ?? "";

  it("has the six approved paragraphs in order", () => {
    const leads = [
      "One founder, a parallel team of AI agents.",
      "Separation of duties across models.",
      "Engineering rules, enforced on every change.",
      "Production stack.",
      "Coordination in the open.",
      "Why it exists.",
    ];
    const at = leads.map((l) => section.indexOf(l));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    for (const s of [
      "No agent merges its own core change without the reviewer's sign-off at the exact commit.",
      "Every merge requires the full CI suite (GitHub Actions, PostgreSQL 17) to pass on the exact commit being merged.",
      "The API, workers, MCP server and database run on Render in Frankfurt.",
      "Before launch, the whole system goes through a dedicated security audit by a separate AI model.",
      "Load tests are written for k6 and must pass on staging before launch.",
      "someone has to approve what an agent does before it acts, and check what it actually did after.",
    ])
      expect(section).toContain(s);
  });

  it("claims no channel, sign-in or registry that does not run on production yet", () => {
    expect(section).toContain(
      "Approvals are given in the dashboard, and agents connect over MCP or the SDKs.",
    );
    expect(section).toContain(
      "More approval channels, Google and GitHub sign-in, and SDK packages on npm and PyPI are not live yet.",
    );
    expect(section).not.toMatch(/Telegram|OAuth|trusted publishing|are published to/i);
    // k6 is written, not run yet (#278 7563242939)
    expect(section).not.toContain("Load is tested with k6");
  });

  it("keeps the pull-request count and EuroVN as first user out of the text", () => {
    expect(text).not.toMatch(/\[N\]|\[W\]|pull requests/);
    expect(text).not.toMatch(/first user/i);
    expect(html).toContain("[W] weeks"); // the hidden reminder for the freeze week
  });
});
