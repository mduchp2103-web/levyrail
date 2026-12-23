// The verify quickstart page (docs/integrations/demo-and-quickstart.md §3 and §5; ops #4 7987667903).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const html = readFileSync(join(__dirname, "..", "landing", "public", "docs-verify.html"), "utf8");
const text = html
  .replace(/<[^>]+>/g, " ")
  .replace(/&#39;/g, "'")
  .replace(/&quot;/g, '"')
  .replace(/\s+/g, " ");

describe("verify quickstart page", () => {
  it("says what is checked: the tool call's claim, not the person's request", () => {
    expect(text).toContain("compares the page with what the agent's tool was called with");
    expect(text).toContain("It does not compare it with what you asked the agent");
  });

  it("states no time until it is measured, and no 'every agent' claim", () => {
    expect(text).not.toMatch(/\b\d+[- ]minutes?\b/i);
    expect(text).toContain("We give a time only after we have measured it");
    expect(text).not.toMatch(/every agent|any agent/i);
  });

  it("keeps keys out of the page and says the n8n path is self-hosted", () => {
    expect(text).toContain("LEVYRAIL_API_KEY");
    expect(html).not.toMatch(/lr_(live|test)_[A-Za-z0-9]/);
    expect(text).toContain("With n8n (self-hosted)");
  });

  it("explains each verdict in the troubleshooting table", () => {
    for (const k of [
      "NOT_FOUND",
      "object_older_than_token",
      "same_second_as_token",
      "403 forbidden_scope",
      "credential_can_write",
      "No verdict yet",
    ])
      expect(text).toContain(k);
  });
  it("names the scope of ADR-032 option 1 and the sandbox refusal (ops 8001400072)", () => {
    expect(text).toContain("An agent key with the actions:write scope.");
    expect(text).toContain("422 sandbox_not_verifiable");
    expect(text).not.toContain("verifications:write");
  });
});
