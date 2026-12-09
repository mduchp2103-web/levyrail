// The glossary and the build-it-yourself comparison (C6, #278) are reached from the other C6
// pages under Read more, not only from the sitemap, and the comparison pages read on to each other.
// Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (slug: string) => readFileSync(resolve(dir, `${slug}.html`), "utf8");
const moreLinks = (slug: string) =>
  [...(/id="more"[\s\S]*?<\/ul>/.exec(read(slug))?.[0] ?? "").matchAll(/href="\/([^"#]*)"/g)].map(
    (m) => m[1] ?? "",
  );

const withGlossary = [
  "how-it-works",
  "levyrail-vs-approval-tools",
  "levyrail-vs-agent-observability",
  "levyrail-vs-workflow-automation",
  "levyrail-vs-building-it-yourself",
  "approve-ai-agent-actions",
  "verify-ai-agent-actions",
  "ai-agents-wordpress",
  "mcp-agent-approval",
  "ai-agent-spending-limits",
  "ai-agent-kill-switch",
  "guide-ai-agent-wordpress",
  "what-is-x402",
  "human-in-the-loop-ai-agents",
  "when-should-ai-agent-ask-approval",
  "ai-agent-audit-trail",
  "ai-agent-api-keys",
];

const comparisons = [
  "levyrail-vs-approval-tools",
  "levyrail-vs-agent-observability",
  "levyrail-vs-workflow-automation",
  "levyrail-vs-building-it-yourself",
];

describe("C6 pages link the glossary and the comparisons", () => {
  it.each(withGlossary)("%s links /glossary once, under Read more", (slug) => {
    expect(moreLinks(slug).filter((h) => h === "glossary")).toHaveLength(1);
  });

  it.each(comparisons.filter((s) => s !== "levyrail-vs-building-it-yourself"))(
    "%s links /levyrail-vs-building-it-yourself under Read more",
    (slug) => {
      expect(moreLinks(slug)).toContain("levyrail-vs-building-it-yourself");
    },
  );

  it("the build-it-yourself page reads on to the other three comparisons", () => {
    const links = moreLinks("levyrail-vs-building-it-yourself");
    for (const c of comparisons.filter((s) => s !== "levyrail-vs-building-it-yourself"))
      expect(links, c).toContain(c);
  });

  it("the glossary links the build-it-yourself comparison", () => {
    expect(moreLinks("glossary")).toContain("levyrail-vs-building-it-yourself");
  });

  it("no Read more list repeats a link, and every link leads to a page", () => {
    for (const slug of [...withGlossary, "glossary"]) {
      const links = moreLinks(slug);
      expect(new Set(links).size, slug).toBe(links.length);
      for (const h of links) expect(() => read(h), `${slug} → /${h}`).not.toThrow();
    }
  });

  it("the observability page makes no claim about what other teams do", () => {
    expect(read("levyrail-vs-agent-observability")).not.toMatch(/many teams/i);
  });
});
