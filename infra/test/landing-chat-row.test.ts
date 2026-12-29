// C9 8168563642: the comparison's chat-approval row says what the docs say (docs-api, docs-mcp),
// true whether or not a chat app is turned on.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const pub = resolve(__dirname, "../landing/public");
const text = (f: string) =>
  readFileSync(resolve(pub, f), "utf8")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");

describe("chat approval: one claim on every page", () => {
  it("the comparison row names the dashboard and a linked chat account", () => {
    expect(text("levyrail-vs-approval-tools.html")).toContain(
      "Approve from a chat app Often In the dashboard, or in a linked chat account when it is turned on",
    );
  });

  it("no page says chat approval is missing at launch", () => {
    for (const f of ["levyrail-vs-approval-tools.html", "compare.html", "faq.html", "index.html"]) {
      expect(text(f)).not.toMatch(/Not at launch; approvals are in the dashboard/);
    }
  });

  it("the docs still say the same thing in their own words", () => {
    expect(text("docs-mcp.html")).toMatch(
      /in the dashboard or, if you turn it on, in a linked chat account/,
    );
  });
});
