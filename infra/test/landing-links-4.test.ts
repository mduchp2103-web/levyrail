// The comparisons with API gateways and agent frameworks (C6) are reached from the other
// comparison pages and the glossary under Read more, not only from the sitemap and footer.
// Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

type Case = { slug: string; expected: string[] };

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (slug: string) => readFileSync(resolve(dir, `${slug}.html`), "utf8");
const moreLinks = (slug: string) =>
  [...(/id="more"[\s\S]*?<\/ul>/.exec(read(slug))?.[0] ?? "").matchAll(/href="\/([^"#]*)"/g)].map(
    (m) => m[1] ?? "",
  );

const added = ["levyrail-vs-api-gateways", "levyrail-vs-agent-frameworks"];
const pages = [
  "levyrail-vs-approval-tools",
  "levyrail-vs-agent-observability",
  "levyrail-vs-workflow-automation",
  "levyrail-vs-building-it-yourself",
  "levyrail-vs-api-gateways",
  "levyrail-vs-agent-frameworks",
  "glossary",
];
// approval-tools and observability fill their four Read more links with closer pages
const cases: Case[] = pages
  .filter((s) => !["levyrail-vs-approval-tools", "levyrail-vs-agent-observability"].includes(s))
  .map((slug) => ({
    slug,
    expected: added.filter((a) => a !== slug),
  }));

describe("the gateway and framework comparisons are linked under Read more", () => {
  it.each(cases)("$slug links $expected", ({ slug, expected }) => {
    const links = moreLinks(slug);
    for (const e of expected) expect(links, `${slug} → /${e}`).toContain(e);
  });

  it.each(pages)("%s does not link to itself under Read more", (slug) => {
    expect(moreLinks(slug)).not.toContain(slug);
  });

  it.each(pages)("%s Read more has no repeat, and every link leads to a page", (slug) => {
    const links = moreLinks(slug);
    expect(new Set(links).size).toBe(links.length);
    for (const h of links) expect(() => read(h), `${slug} → /${h}`).not.toThrow();
  });

  it("the agent frameworks page never says money", () => {
    expect(read("levyrail-vs-agent-frameworks")).not.toMatch(/\bmoney\b/i);
  });
});
