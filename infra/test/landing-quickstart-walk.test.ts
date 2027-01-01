// /docs-quickstart, followed on a clean stack at the release (levyrail-ops #5, debut list item 8):
// the policy step says every workspace starts with "ask before every action" (docs/api-spec-v1.md,
// ask-first.v1) and that a new one is JSON for now; the agent waits until the action
// is AUTHORIZED. Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const t = read("infra/landing/public/docs-quickstart.html")
  .replace(/<[^>]+>/g, "")
  .replace(/\s+/g, " ");

describe("the quickstart as a new user follows it", () => {
  it("says the starting policy asks a person, and how a new one is written today", () => {
    expect(t).toContain(
      "Every workspace starts with a policy that asks a person before every action, so you can keep it and go on. To let the agent do some things alone, publish a new policy under Policies. For now a policy is written in JSON, a structured text format, so this step is for whoever on your team writes code.",
    );
    expect(t).not.toContain("Choose what the agent may do alone and what needs a person.");
    expect(read("docs/api-spec-v1.md")).toMatch(
      /`ask-first\.v1`[^\n]*\n\s*`\{ "schema": "levyrail\.policy\.v1", "default": "REQUIRE_APPROVAL", "rules": \[\] \}`\. It is the\s+policy every org starts with/,
    );
  });

  it("says how the agent waits for a person", () => {
    expect(t).toContain(
      "While it waits, the agent checks the action and goes on only once it is approved (AUTHORIZED); any other final answer means stop.",
    );
    const mcp = read("packages/mcp-server/src/server.ts");
    expect(mcp).toContain('"get_action"');
    expect(mcp).toContain("authorization_status");
    const status = read("packages/contracts/src/api/status.ts");
    for (const s of ["PENDING", "AUTHORIZED", "REJECTED", "EXPIRED", "CANCELLED", "INVALIDATED"])
      expect(status).toContain(`"${s}"`);
  });
});
