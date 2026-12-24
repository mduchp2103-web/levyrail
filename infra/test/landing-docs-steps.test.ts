// The API and Python docs pages walk the whole path, not only the proposal (C3's quickstart walk,
// ops #4 8034086180, items 3 and 4): approve with a person's key, take the one-time token, report
// the result with its body, read the receipt. Source: docs/integrations/quickstart.md.
// Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const code = (name: string) =>
  [...readFileSync(resolve(dir, name), "utf8").matchAll(/<pre><code>([\s\S]*?)<\/code><\/pre>/g)]
    .map((m) => (m[1] ?? "").replace(/&quot;/g, '"').replace(/&#x27;/g, "'"))
    .join("\n");

describe("the docs pages walk from proposal to receipt", () => {
  it("the REST API page gives each call in order, approval by a person's key", () => {
    const c = code("docs-api.html");
    const order = [
      '"https://api.levyrail.com/v1/actions"',
      "/v1/approvals/$ACTION_ID/decision",
      "/v1/actions/$ACTION_ID/execution-token",
      "/v1/actions/$ACTION_ID/result",
      "/v1/actions/$ACTION_ID/receipt",
    ].map((s) => c.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const approve = c.slice(order[1], order[2]);
    expect(approve).toMatch(/YOUR_HUMAN_KEY/);
    expect(approve).toMatch(/"decision": "approve", "snapshot_hash"/);
    const report = c.slice(order[3], order[4]);
    for (const field of ['"execution_token"', '"outcome"', '"cost"', '"provider_request_id"'])
      expect(report).toContain(field);
  });

  it("the Python page has the install line, the approval and the report body", () => {
    const c = code("docs-python.html");
    expect(c).toMatch(/^pip install levyrail$/m);
    expect(c).toMatch(/human\.actions\.decide\(/);
    expect(c).toMatch(/issue_execution_token\(/);
    for (const field of ['"execution_token"', '"outcome"', '"cost"'])
      expect(c.slice(c.indexOf("report_result("))).toContain(field);
    expect(c).toMatch(/\.receipt\(/);
  });

  it("every curl body on the REST API page is JSON once its shell variables are filled in (C9)", () => {
    const html = readFileSync(resolve(dir, "docs-api.html"), "utf8")
      .replace(/&quot;/g, '"')
      .replace(/&#x27;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
    const bodies = [...html.matchAll(/-d '([\s\S]*?)'\s*<\/code>/g)].map((m) => m[1] ?? "");
    expect(bodies.length).toBeGreaterThanOrEqual(3);
    for (const body of bodies) {
      // '"$VAR"' and '"$(command …)"' close the shell quote to put a value in: give each a string
      const json = body.replace(/'"\$(\([^']*'[^']*'[^)]*\)|\w+)"'/g, "VALUE");
      expect(() => JSON.parse(json) as unknown, body).not.toThrow();
    }
  });
});
