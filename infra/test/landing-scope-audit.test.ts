// C5 docs pages say only what is true at launch (C6 audit, #278 comment 7552292208): no cost
// cap, no fixed quota or set-up time, no share link before the publication routes exist, no
// model providers, no claim about "most" agent tools. Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const html = (slug: string) =>
  readFileSync(resolve(root, `infra/landing/public/${slug}.html`), "utf8");
const text = (slug: string) =>
  html(slug)
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/\s+/g, " ");

describe("C5 docs pages match the beta scope", () => {
  it("the quickstart names no cost cap, set-up time or fixed daily number", () => {
    const t = text("docs-quickstart");
    expect(t).not.toMatch(/cost cap|\bcap\b/i);
    expect(t).not.toMatch(/\bminutes?\b/i);
    expect(t).not.toMatch(/\d+ actions per day/i);
    expect(t).toContain("Free during launch, with a daily limit on new actions.");
    expect(t).toContain("GET /v1/usage");
    expect(t).toContain("Your workspace has a monthly budget;");
  });

  it("the receipts page says budget, and offers no share link while publication is planned", () => {
    const t = text("docs-receipts");
    const article = /<article>([\s\S]*?)<\/article>/.exec(html("docs-receipts"))?.[1] ?? "";
    expect(t).not.toMatch(/\bcap\b/i);
    expect(t).toContain("The estimate is checked against your budget before the action runs.");
    expect(article).not.toMatch(/read-only link|auditor|publish/i);
    expect(t).toContain("Public links to receipts are not available yet.");
    const spec = readFileSync(resolve(root, "docs/api-spec-v1.md"), "utf8");
    expect(spec).toMatch(/\| `GET \/public\/receipts\/\{public_id\}`\s*\|[^\n]*`planned`/);
  });

  it("the security page names no model providers", () => {
    expect(text("security")).not.toMatch(/model providers?/i);
  });

  it("the MCP page claims nothing about most or any agent tools", () => {
    const t = text("docs-mcp");
    expect(t).not.toMatch(/\b(most|many|any) agents?( tools?)?\b/i);
    expect(t).toContain("If your agent tool reads an mcpServers block, it looks like this:");
  });
});
