// R7W-2 and R7W-4 (C9, ops #5 8162161505): of the MCP server's three extra tools, two check results
// and one reads a client's confirmations; they are switched on server-wide, not per account. A
// person approves the action in the dashboard or a linked chat, said once. Static files:
// two-tenant N/A.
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
    .replace(/ ([,.;:])/g, "$1");
const readme = readFileSync(resolve(root, "README.md"), "utf8").replace(/\s+/g, " ");

describe("R7W-2: the MCP page and the README do not call get_confirmations a check", () => {
  it("the MCP page's meta names two checks and one read of confirmations, within 160", () => {
    const metas = [
      ...raw("docs-mcp.html").matchAll(
        /<meta\s+(?:name|property)="(?:description|og:description)"\s+content="([^"]*)"/g,
      ),
    ];
    expect(metas).toHaveLength(2);
    for (const [, m] of metas) {
      expect(m).toBe(
        "Connect an agent to the Levyrail MCP server with one header. Seven tools propose, report and read; two check results; one reads confirmations. None can approve.",
      );
      expect(m?.length).toBeLessThanOrEqual(160);
    }
  });

  it("the MCP page and the README say what each extra tool does", () => {
    expect(text("docs-mcp.html")).toContain(
      "Three more tools work when they are switched on: verify asks Levyrail to read back what the agent did and get_verification reads that check; get_confirmations reads your client's confirmations of a receipt.",
    );
    expect(readme).toContain(
      "Three more tools work when they are switched on: `verify` and `get_verification` check results; `get_confirmations` reads your client's confirmations of a receipt.",
    );
    expect(text("docs-mcp.html")).not.toMatch(
      /switched on for your account|three more to check results/,
    );
  });
});

describe("R7W-4: where a person approves, said once", () => {
  it.each([
    [
      "docs-mcp.html",
      "must not be able to approve itself; when needed, a person approves the action in the dashboard or, if you turn it on, in a linked chat account.",
    ],
    [
      "docs-api.html",
      "With REQUIRE_APPROVAL, a person approves the action in the dashboard or, if you turn it on, in a linked chat account.",
    ],
  ])("%s", (page, sentence) => {
    expect(text(page)).toContain(sentence);
    expect(text(page)).not.toContain("A person approves in the dashboard");
  });

  it("the Shopify card names what a store changes", () => {
    expect(text("integrations.html")).toContain(
      "Levyrail will check that the product, article or refund shows the change the agent made.",
    );
  });
});
