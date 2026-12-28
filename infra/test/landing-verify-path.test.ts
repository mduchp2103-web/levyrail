import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Coordinator 8136495663, C9 8136297250 rows 8, 9 and 14: the first run starts with verify,
// propose and approve come second, and only the five types the API accepts are named.
const page = (name: string): string =>
  readFileSync(join(__dirname, "..", "landing", "public", name), "utf8");

const ACCEPTED = [
  "notion.create_page",
  "notion.update_page",
  "shopify.publish_product",
  "shopify.publish_article",
  "shopify.refund_order",
];

describe("the verify path comes first", () => {
  it("the no-code quickstart connects a source and verifies before it sets a policy", () => {
    const html = page("docs-quickstart.html");
    const connect = html.indexOf("<strong>Connect Notion.</strong>");
    const verify = html.indexOf("<strong>Check its work.</strong>");
    const policy = html.indexOf("<strong>Set your policy.</strong>");
    expect(connect).toBeGreaterThan(0);
    expect(verify).toBeGreaterThan(connect);
    expect(policy).toBeGreaterThan(verify);
    expect(html).toContain("<code>verify</code>");
    expect(html).toContain("<code>NOT_FOUND</code>");
    expect(html).not.toMatch(/content="[^"]*set a policy\."/);
    // C9 8136637369: no list of verifications yet, so the page names how to reach the record
    expect(html).toContain("<code>/v/</code>");
    expect(html).toContain('<li id="verify">');
  });

  it("the API page shows POST /v1/verifications before it proposes, with the five types only", () => {
    const html = page("docs-api.html");
    const verify = html.indexOf('<h2 id="verify">');
    expect(verify).toBeGreaterThan(0);
    expect(verify).toBeLessThan(html.indexOf('<h2 id="propose">'));
    expect(html).toContain("/v1/verifications");
    for (const t of ACCEPTED) expect(html).toContain(`<code>${t}</code>`);
    const section = html.slice(verify, html.indexOf('<h2 id="propose">'));
    expect(section).not.toMatch(/slack|stripe|gmail/i);
    expect(section).toContain("&quot;since&quot;");
  });

  it("the Python page shows client.verify before it proposes", () => {
    const html = page("docs-python.html");
    const verify = html.indexOf('<h2 id="verify">');
    expect(verify).toBeGreaterThan(0);
    expect(verify).toBeLessThan(html.indexOf('<h2 id="propose">'));
    expect(html).toContain("client.verify(");
    expect(html).toContain("client.get_verification(");
  });

  it("the verify topic page does not say the agent's work was approved first", () => {
    const html = page("verify-ai-agent-actions.html");
    expect(html).not.toContain("does the approved work");
    expect(html).toMatch(/whether\s+or\s+not\s+a\s+person\s+approved\s+it\s+first/);
  });
});
