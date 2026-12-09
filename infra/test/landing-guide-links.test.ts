// Each use case page points to the guide that explains its topic in general terms (C6, #278
// 7546593463 item 5), so a reader and a crawler can go from the product page to the how-to and back.
// The guides link back to their use cases (landing-guides.test.ts). Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const more = (slug: string) =>
  /id="more"[\s\S]*?<\/ul>/.exec(readFileSync(resolve(dir, `${slug}.html`), "utf8"))?.[0] ?? "";

const related: [string, string][] = [
  ["approve-ai-agent-actions", "human-in-the-loop-ai-agents"],
  ["verify-ai-agent-actions", "human-in-the-loop-ai-agents"],
  ["ai-agents-wordpress", "guide-ai-agent-wordpress"],
  ["ai-agent-spending-limits", "what-is-x402"],
  ["ai-agent-kill-switch", "human-in-the-loop-ai-agents"],
  ["mcp-agent-approval", "human-in-the-loop-ai-agents"],
];

describe("use case pages link to their guide", () => {
  it.each(related)("%s → /%s, once, under Read more", (page, guide) => {
    const m = more(page);
    expect(m.split(`href="/${guide}"`).length - 1).toBe(1);
    const hrefs = [...m.matchAll(/href="([^"]+)"/g)].map((x) => x[1]);
    expect(new Set(hrefs).size).toBe(hrefs.length);
  });
});
