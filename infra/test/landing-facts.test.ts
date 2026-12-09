// The C6 pages state launch facts exactly: anything Levyrail cannot verify is SELF-REPORTED or
// UNKNOWN (no promise that it will read results later), approval is kept away from agent keys
// without suggesting user roles (the beta has one person per account), and no sentence claims
// "many" or "most" tools do something.
// Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (slug: string) => readFileSync(resolve(dir, `${slug}.html`), "utf8");
const visibleText = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const unverified =
  "Everything else is marked SELF-REPORTED, or UNKNOWN when the outcome is unclear.";
const verifyPages = [
  "levyrail-vs-agent-observability",
  "levyrail-vs-approval-tools",
  "verify-ai-agent-actions",
];

const c6Pages = [
  "levyrail-vs-approval-tools",
  "levyrail-vs-agent-observability",
  "levyrail-vs-workflow-automation",
  "levyrail-vs-building-it-yourself",
  "levyrail-vs-api-gateways",
  "levyrail-vs-agent-frameworks",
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

describe("C6 pages state launch facts exactly", () => {
  it.each(verifyPages)("%s marks unverified actions SELF-REPORTED or UNKNOWN", (slug) => {
    const html = read(slug);
    expect(html).toContain(unverified);
    expect(visibleText(html)).toContain(unverified);
    expect(html).not.toContain("until Levyrail can read");
  });

  it("human-in-the-loop never speaks of separate roles", () => {
    expect(read("human-in-the-loop-ai-agents")).not.toMatch(/separate roles/i);
  });

  it.each(c6Pages)("%s has no sentence starting with Many or Most", (slug) => {
    expect(visibleText(read(slug))).not.toMatch(/(^|[.!?]\s+)(Many|Most)\s/);
  });
});
