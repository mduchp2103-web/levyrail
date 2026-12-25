// /integrations: Notion is listed with the scope that ran in production, page updates read back
// with a read-only key (ops #4, wave 1 item 3), and is no longer under "Coming soon".
// Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const html = readFileSync(
  resolve(import.meta.dirname, "../landing/public/integrations.html"),
  "utf8",
);
const text = (s: string) =>
  s
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const card =
  /<li class="card ints-card"[^>]*>(?:(?!<\/li>)[\s\S])*?<h3>Notion<\/h3>[\s\S]*?<\/li>/.exec(
    html,
  )?.[0] ?? "";

describe("/integrations: Notion", () => {
  it("has a card with its real scope, and is not Coming soon", () => {
    expect(card).toContain("<h3>Notion</h3>");
    expect(text(card)).toContain(
      "After an agent updates a Notion page, Levyrail reads the page back with the read-only Notion connection you set up, and records what it found. Page updates only, for now.",
    );
    expect(card).not.toMatch(/Coming soon/);
    expect(card).toMatch(/Beta/);
  });
});
