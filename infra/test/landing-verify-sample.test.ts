import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { notionCreatePageAdapter } from "../../packages/connectors-verified/src/notion-create-page.js";
import { Since } from "../../packages/contracts/src/api/verifications.js";

// The verify-only sample on the home page must be one the connector itself accepts (C9, ops #4
// 8052522959 finding 1): its `expected` goes through the adapter's own prepare(), with a real-shaped
// UUID in place of each placeholder.
const html = readFileSync(resolve(__dirname, "../landing/public/index.html"), "utf8");
const decode = (s: string) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

describe("home page verify sample", () => {
  it("its expected payload passes the notion.create_page connector's own check", () => {
    const block = [...html.matchAll(/<pre><code>([\s\S]*?)<\/code><\/pre>/g)]
      .map((m) => decode(m[1] ?? ""))
      .find((c) => c.includes("/v1/verifications") && c.includes("notion.create_page"));
    expect(block, "the verify sample").toBeDefined();
    const body = /-d '([\s\S]*?)'\s*$/.exec(block ?? "")?.[1] ?? "";
    // `since` stays a placeholder (a date would age past the 7-day limit); the sentence before
    // the sample gives its exact form, which the contract requires: UTC with milliseconds.
    expect(Since.safeParse("2026-12-23T09:00:00.000Z").success).toBe(true);
    expect(Since.safeParse("2026-12-23T09:00:00Z").success).toBe(false);
    expect(html).toMatch(
      /<code>since<\/code> is when your agent started:\s+UTC, with milliseconds/,
    );
    const json = body.replace(/"<[^">]*>"|"…"/g, '"0b7f3c1e-2a4d-4c8e-9f10-6a5b4c3d2e1f"');
    const parsed = JSON.parse(json) as { expected: Record<string, unknown> };
    expect(() =>
      (notionCreatePageAdapter as unknown as { prepare(p: unknown): unknown }).prepare(
        parsed.expected,
      ),
    ).not.toThrow();
  });
});
