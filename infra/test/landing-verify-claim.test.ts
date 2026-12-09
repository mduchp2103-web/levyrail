// What Levyrail verifies at launch (C6): customers use delegated mode, where the one independent
// check is http_check on an http.request action (packages/actions-core/src/adapters/http-request.ts).
// Levyrail reads a public HTTPS page the agent names when it proposes and compares it with what the
// agent declared. The WordPress read-back through the site (cms.publish_post) is managed mode, an
// internal demo, so no C6 page may list "posts on WordPress" as a launch check or say that Levyrail
// reads the post back from the site.
// Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, `${name}.html`), "utf8");
const text = (s: string) =>
  s
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");

const c6Pages = [
  "levyrail-vs-agent-frameworks",
  "levyrail-vs-agent-observability",
  "levyrail-vs-api-gateways",
  "levyrail-vs-approval-tools",
  "levyrail-vs-building-it-yourself",
  "levyrail-vs-workflow-automation",
  "glossary",
  "how-it-works",
  "ai-agent-api-keys",
  "ai-agent-audit-trail",
  "ai-agent-kill-switch",
  "ai-agent-spending-limits",
  "ai-agents-wordpress",
  "approve-ai-agent-actions",
  "guide-ai-agent-wordpress",
  "human-in-the-loop-ai-agents",
  "mcp-agent-approval",
  "verify-ai-agent-actions",
  "what-is-x402",
  "when-should-ai-agent-ask-approval",
];

// the pages that list what Levyrail verifies at launch
const listing = [
  "levyrail-vs-agent-frameworks",
  "levyrail-vs-agent-observability",
  "levyrail-vs-api-gateways",
  "levyrail-vs-approval-tools",
  "levyrail-vs-building-it-yourself",
  "levyrail-vs-workflow-automation",
  "verify-ai-agent-actions",
];

describe("what Levyrail verifies at launch", () => {
  it("no C6 page lists WordPress posts as a launch check or reads the post back from the site", () => {
    for (const slug of c6Pages)
      expect(text(read(slug)), slug).not.toMatch(
        /Posts on WordPress|Yes for WordPress|read the post back from the site|reads the post back from (WordPress|your site)/i,
      );
  });

  it("each page that lists the checks names a public page the agent names", () => {
    for (const slug of listing)
      expect(text(read(slug)), slug).toMatch(/a public page the agent names/i);
  });

  it("the WordPress pages say Levyrail reads the post's public page", () => {
    for (const slug of ["ai-agents-wordpress", "guide-ai-agent-wordpress"])
      expect(text(read(slug)), slug).toMatch(/Levyrail (then )?reads the post's public page/);
  });
});
