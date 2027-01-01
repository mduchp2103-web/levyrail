// Launch-accurate wording on the C6 pages (C6, #278, content audit): one word for the budget,
// one person per account in the beta, agent keys never run actions, and no counts of other
// tools or teams. Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const text = (slug: string) =>
  readFileSync(resolve(dir, `${slug}.html`), "utf8")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/\s+/g, " ");

const c6 = [
  "how-it-works",
  "levyrail-vs-approval-tools",
  "levyrail-vs-agent-observability",
  "approve-ai-agent-actions",
  "verify-ai-agent-actions",
  "ai-agents-wordpress",
  "mcp-agent-approval",
  "ai-agent-kill-switch",
  "guide-ai-agent-wordpress",
  "human-in-the-loop-ai-agents",
  "when-should-ai-agent-ask-approval",
  "ai-agent-audit-trail",
  "ai-agent-api-keys",
];

describe("C6 pages use launch-accurate wording", () => {
  it.each(c6)("%s says budget, not cost cap, and names no editor role", (slug) => {
    const t = text(slug);
    expect(t).not.toMatch(/cost cap|against a cap|under the cap|above the cap|Set a cap/i);
    expect(t).not.toMatch(/\beditor\b/i);
    expect(t).not.toMatch(/propose and run actions/);
    expect(t).not.toMatch(/\b(most|many) (approval tools|send|agent tools)\b/i);
    expect(t).not.toMatch(/must be approved again|needs approval again|or the draft changes/);
  });

  it("how-it-works speaks of the actions the agent proposes, and a retry needs approval only if policy asks", () => {
    const t = text("how-it-works");
    expect(t).toContain("Every action your agent proposes follows the same steps");
    expect(t).toContain("a new approval if your policy asks for one");
    expect(t).toContain("VERIFIED only when every planned check passed");
  });

  it("agent keys propose and report; the token is asked for once allowed or approved", () => {
    const t = text("approve-ai-agent-actions");
    expect(t).toContain(
      "Agent keys can propose actions and report results. Only a person can approve.",
    );
    expect(t).toContain(
      "Once your rules or a person allow an action, the agent gets a one-time permission to run it",
    );
  });

  it("a changed version is proposed again, and an approval-only tool is one tool", () => {
    expect(text("approve-ai-agent-actions")).toContain(
      "The agent must propose the changed version again.",
    );
    expect(text("ai-agents-wordpress")).toContain(
      "Edit it afterwards and the agent must propose it again.",
    );
    expect(text("levyrail-vs-approval-tools")).toContain("it takes the agent's word");
  });

  it("the kill switch refuses new actions; an agent key cannot switch anything", () => {
    expect(text("guide-ai-agent-wordpress")).toContain(
      "refuses new actions from every agent of an organisation",
    );
    expect(text("ai-agent-kill-switch")).toContain("An agent key cannot switch anything off or on");
  });
});
