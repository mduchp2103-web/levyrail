// Round 3 and area 18 words (ops #5 8133381280; R11-2, R11-4, R11-6 and F8-11 on ops #2): the site,
// llms.txt and the README claim no more than the product does. Static files: two-tenant N/A.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const pub = resolve(root, "infra/landing/public");
const raw = (page: string) => readFileSync(resolve(pub, page), "utf8");
const text = (page: string) =>
  raw(page)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .replace(/ ([.,:;)])/g, "$1");
const readme = readFileSync(resolve(root, "README.md"), "utf8").replace(/\s+/g, " ");

describe("the public words claim no more than the product does", () => {
  it("R11-2: the receipt standard names every reason a receipt shows no signature", () => {
    const t = text("receipt-standard.html");
    expect(t).toContain("a sandbox action, or a payment on a test network.");
    expect(t).toContain("A payment on a test network is never signed either.");
    expect(t).toContain(
      "On a public receipt, no signature is shown when the receipt names a private address.",
    );
  });

  it("R11-4: the MCP page and the README name two tools that check results and one that reads confirmations", () => {
    const t = text("docs-mcp.html");
    for (const tool of ["verify", "get_verification", "get_confirmations"]) {
      expect(t, tool).toContain(tool);
      expect(readme, tool).toContain(`\`${tool}\``);
    }
    expect(raw("docs-mcp.html")).toContain(
      "two check results; one reads confirmations. None can approve.",
    );
  });

  it("R11-6: the README says what is checked in beta and how far the n8n node was tried", () => {
    expect(readme).toContain("verified where Levyrail can read the result back.**");
    expect(readme).not.toMatch(/verified proof of what they actually did/);
    expect(readme).toContain(
      "In beta, Levyrail can check a Notion page through a read-only connection",
    );
    expect(readme).not.toMatch(/not tested inside n8n/);
    expect(readme).toContain("it has run in a local n8n against a stand-in for the API");
  });

  it("F8-11: no line says every action gets an independent check, without 'where it can'", () => {
    expect(raw("index.html")).toContain("checks the result at the source where it can,");
    expect(raw("llms.txt")).toContain("Levyrail checks the result at the source where it can.");
    const faq = raw("faq.html");
    expect(
      text("faq.html").match(/then verified where Levyrail can read the result back\./g),
    ).toHaveLength(2);
    expect(faq).not.toMatch(/token, then verified\. /);
    expect(raw("levyrail-vs-agent-observability.html")).not.toMatch(
      /checks the result at the source, keeps/,
    );
  });

  it("R11-10: approval is by a person, not tied to the dashboard alone", () => {
    expect(text("docs-mcp.html")).toContain(
      "must not be able to approve itself; when needed, a person approves the action in the dashboard",
    );
    expect(text("docs-api.html")).toContain(
      "With REQUIRE_APPROVAL, a person approves the action in the dashboard",
    );
    const faq = raw("faq.html");
    expect(faq).not.toMatch(/approved in the dashboard when needed/);
    expect(faq.match(/approved by a person when needed/g)).toHaveLength(2);
  });
});
