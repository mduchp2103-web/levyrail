// First visit of an agency owner: plain sentences where the page used terms nobody had explained.
// Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const text = (page: string): string =>
  readFileSync(resolve(import.meta.dirname, "../landing/public", page), "utf8")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ");

describe("plain words on a first visit", () => {
  it.each([
    [
      "docs-quickstart.html",
      "a remote MCP server (a web address the tool connects to) with a custom header (one extra line that holds your agent key)",
      "server with a custom header.",
    ],
    [
      "ai-agents-wordpress.html",
      "its own public address, like yoursite.com/my-post/ rather than yoursite.com/?p=123.",
      "query string",
    ],
    ["security.html", "Where Levyrail runs, how it keeps your API keys", "What we can say today"],
    ["verify-ai-agent-actions.html", "in the same size as VERIFIED", "in the same type size"],
    ["index.html", "you can ask the agent to check what it just did", "has a verify tool"],
  ])("%s", (page, now, before) => {
    expect(text(page)).toContain(now);
    expect(text(page)).not.toContain(before);
  });
});
