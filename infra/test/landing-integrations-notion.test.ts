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
const atLaunch = html.split('id="at-launch"')[1]?.split('id="coming-soon"')[0] ?? "";
const soon = html.split('id="coming-soon"')[1]?.split('id="ask"')[0] ?? "";

describe("/integrations: Notion", () => {
  it("is in the at-launch table with its real scope, and not under Coming soon", () => {
    expect(atLaunch).toContain('<th scope="row">Notion check</th>');
    expect(text(atLaunch)).toContain(
      "After an agent updates a Notion page, Levyrail reads the page back with the read-only Notion connection you set up, and records what it found. Page updates only, for now.",
    );
    expect(soon).not.toMatch(/Notion/);
  });
});
