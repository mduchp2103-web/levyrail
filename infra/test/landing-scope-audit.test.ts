// C5 pages say only what is true at launch (C6 audit, #278 comment 7552292208): no cost cap,
// no fixed quota or set-up time, no share link before the publication routes exist, no model
// providers, no claim about "most" agent tools. Two-tenant data: N/A (static text).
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
    expect(t).toContain(
      'Settings › General in the dashboard ("Actions today") shows your limit and what is left today.',
    );
    expect(t).toContain("Your workspace has a monthly budget;");
  });

  it("the receipts page says budget, and offers no share link while publication is planned", () => {
    const t = text("docs-receipts");
    const article = /<article>([\s\S]*?)<\/article>/.exec(html("docs-receipts"))?.[1] ?? "";
    expect(t).not.toMatch(/\bcap\b/i);
    expect(t).toContain("The estimate is checked against your budget before the action runs.");
    expect(article).not.toMatch(
      /read-only link|\bpublish(ed|es)? (a |the )?(receipts?|links?)|auditor/i,
    );
    expect(t).toContain(
      "An admin of the workspace can make a public link on the receipt page once the action has succeeded and been verified with stored evidence read from a public address.",
    );
    const spec = readFileSync(resolve(root, "docs/api-spec-v1.md"), "utf8");
    expect(spec).toMatch(
      /\| `GET \/public\/receipts\/\{public_id\}`\s*\|[^\n]*`(planned|implemented)`/,
    );
  });

  it("the security page names no model providers", () => {
    expect(text("security")).not.toMatch(/model providers?/i);
  });

  it("the MCP and docs pages claim nothing about most or any agent tools", () => {
    for (const slug of ["docs-mcp", "docs"])
      expect(text(slug), slug).not.toMatch(
        /\b(most|many|any) agents?( tools?)?\b|speaks (MCP|the Model Context Protocol)/i,
      );
    expect(text("docs-mcp")).toContain(
      "If your agent tool reads an mcpServers block, the block looks like this:",
    );
    expect(text("docs")).toMatch(
      /MCP server\s*: seven tools for an agent tool that can use a remote MCP server\./,
    );
  });

  it("the home page says budget, not cost cap, and offers no share link", () => {
    const t = text("index");
    expect(t).not.toMatch(/cost cap|\bcap\b/i);
    expect(t).not.toMatch(/share the receipt|read-only link/i);
    expect(t).toContain("The cost is checked against your budget before the action runs");
    expect(t).toContain("Every workspace has a spending limit, and new calls stop there");
    // moved verbatim: the table to /compare, the demo to /how-it-works (rule 9 8086496547)
    expect(text("compare")).toContain("Stops spending at the budget");
    const how = text("how-it-works");
    expect(how.match(/within the budget/g)).toHaveLength(1);
    expect(how).toContain("and the budget holds.");
  });

  it("home and early access name no fixed daily number except the pinned note (#278 7552687341)", () => {
    const index = text("index");
    // index.html:103 stays until the coordinator answers: merged landing.test.ts:290 pins it
    expect(index.match(/\d+ actions per day/g)).toHaveLength(1);
    expect(html("index")).toContain(
      '<p class="note">Free during launch: 100 actions per day per account.</p>',
    );
    expect(index).toContain("A daily limit on new actions");
    expect(index).toContain("free during launch with a daily limit on new actions.");
    const early = text("early-access");
    expect(early).not.toMatch(/\d+ actions per day/);
    expect(early).toContain("Free during launch, with a daily limit on new actions.");
  });

  it("WordPress read-back is described as the demo; on a customer site Levyrail reads the target of the action (#278 7553464172)", () => {
    const readBack =
      /\breads? (the \w+ |it )?back (from|on) (the |your |its )?(\w+ )?(site|website|own)\b/gi;
    for (const slug of ["integrations", "docs-receipts"]) {
      expect(text(slug).match(readBack)).toBeNull();
    }
    // The WordPress demo moved to /how-it-works (rule 9 8086496547); the home page has no read-back.
    expect(text("index").match(readBack)).toBeNull();
    // On /how-it-works the only read-back is the demo's, through the site's API.
    expect(text("how-it-works").match(readBack)).toEqual(["reads the post back from the site"]);
    expect(text("how-it-works")).toContain("Levyrail then reads the post back from the site's API");
    // "title and text match" stays only on the receipt inside the labelled WordPress demo.
    expect(text("how-it-works").match(/title and text match/g)).toHaveLength(1);
    expect(text("how-it-works")).toMatch(
      /A demo WordPress site .*independent read of the post: title and text match/,
    );
    expect(text("how-it-works")).toContain(
      "In our demo, an agent publishes a post on a WordPress site.",
    );
    expect(text("docs-receipts")).toContain(
      "for example the page the action published: Levyrail read it after the action and found what was declared.",
    );
    expect(text("how-it-works")).toContain(
      "On your own site, Levyrail reads a public HTTPS page you name, such as the published post.",
    );
    expect(text("integrations")).toContain(
      "Levyrail reads a public HTTPS page you name, such as the published post, and records what it found.",
    );
  });
});
