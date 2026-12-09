// The comparison page and "How it works" also point to the guides that go deeper on their topic
// (C6, #278 7547679686). Each guide link appears once, under Read more, and leads to a page that
// exists. Two-tenant data: N/A (static text).
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const more = (slug: string) =>
  /id="more"[\s\S]*?<\/ul>/.exec(readFileSync(resolve(dir, `${slug}.html`), "utf8"))?.[0] ?? "";

const links: [string, string[]][] = [
  [
    "levyrail-vs-approval-tools",
    ["when-should-ai-agent-ask-approval", "human-in-the-loop-ai-agents"],
  ],
  ["how-it-works", ["human-in-the-loop-ai-agents", "ai-agent-audit-trail"]],
];

describe("comparison and how it works link to guides", () => {
  it.each(links)("%s → %j, once each, under Read more", (page, guides) => {
    const m = more(page);
    for (const g of guides) {
      expect(existsSync(resolve(dir, `${g}.html`)), g).toBe(true);
      expect(m.split(`href="/${g}"`).length - 1, g).toBe(1);
    }
    const hrefs = [...m.matchAll(/href="([^"]+)"/g)].map((x) => x[1]);
    expect(new Set(hrefs).size).toBe(hrefs.length);
  });
});
