// Round 3 words on the landing (ops #5 8097029526; findings R11-1, R11-5, R11-8, R8-5 and the
// landing part of R4-3 on ops #2): each page says no more than the product does. Static files, so
// the two-tenant rule is N/A.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const text = (page: string) =>
  readFileSync(resolve(dir, `${page}.html`), "utf8")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .replace(/ ([.,:;])/g, "$1");

describe("round 3: the landing claims no more than the product does", () => {
  it("R11-1: the proof says what a client can check, not that no trust is needed", () => {
    const t = text("index");
    expect(t).toContain(
      "Proof your client can check: that Levyrail recorded it, and that the record has not changed since.",
    );
    expect(t).not.toMatch(/without trusting us/i);
  });

  it("R11-5: the spending limit is monthly and cannot be changed yet", () => {
    expect(text("index")).toContain("The limit is monthly and cannot be changed yet.");
    expect(text("docs-quickstart")).toContain(
      "Your workspace has a monthly budget; it cannot be changed yet,",
    );
  });

  it("R11-8: after a revoke, a late report does not settle the action", () => {
    const stays = "an action whose token was revoked stays UNKNOWN until a person resolves it.";
    expect(text("how-it-works")).toContain(`Reports are still accepted, but ${stays}`);
    expect(text("how-it-works")).not.toContain("so the record stays complete");
    expect(text("ai-agent-kill-switch")).toContain(`Results are still accepted, but ${stays}`);
  });

  it("R8-5: the WordPress password Levyrail holds is named, for its own demo site only", () => {
    expect(text("security")).toContain(
      "It holds a WordPress password only for its own demo site, where it publishes the post itself.",
    );
  });

  it("R4-3: verified means a read of the target that found what was declared", () => {
    expect(text("docs-receipts")).toContain(
      "for example the page the action published, read by Levyrail after the action, which found what was declared.",
    );
    expect(text("index")).toContain(
      "Levyrail read the target itself after the action, for example the page your agent published, found what was declared, and stored what it read.",
    );
    for (const page of ["index", "docs-receipts"])
      expect(text(page), page).not.toMatch(/a public page you named/);
  });
});
