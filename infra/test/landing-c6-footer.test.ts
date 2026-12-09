// C6 content pages (#278) carry the site footer, Learn column included, exactly as /about has it,
// so no guide or comparison page drifts from the rest of the site.
// Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, `${name}.html`), "utf8");
const footers = (html: string) =>
  [...html.matchAll(/<footer>[\s\S]*?<\/footer>/g)].map((m) => m[0]);

const pages = [
  "how-it-works",
  "levyrail-vs-approval-tools",
  "levyrail-vs-agent-observability",
  "levyrail-vs-workflow-automation",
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

describe("C6 pages share the /about footer", () => {
  const about = footers(read("about"));

  it("/about has one footer with a Learn column", () => {
    expect(about).toHaveLength(1);
    expect(about[0]).toContain('href="/how-it-works"');
  });

  it.each(pages)("%s has the same footer as /about", (page) => {
    expect(footers(read(page))).toEqual(about);
  });
});
