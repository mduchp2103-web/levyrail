// Agent names on the per-agent install pages (C6; maintainer decision, ops #1 7750312832).
// Only connect-*.html may name an AI agent product (Claude, Codex, ChatGPT, Copilot), and only as
// plain text: no logo, no image. Every other page still names none (landing.test.ts "names no
// competitor", landing-meta.test.ts "titles and descriptions claim nothing").
// Two-tenant data: N/A (static text).
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const pages = readdirSync(dir).filter((f) => f.endsWith(".html"));
const connect = pages.filter((p) => /^connect-[a-z0-9-]+\.html$/.test(p));
const read = (p: string) => readFileSync(resolve(dir, p), "utf8");
const names = /\b(Claude|Codex|ChatGPT|Copilot)\b/i;

describe("agent names on the install pages", () => {
  it("the exemption covers only connect-<agent>.html files", () => {
    for (const p of connect) expect(p).toMatch(/^connect-[a-z0-9-]+\.html$/);
    for (const p of [
      "index.html",
      "docs-mcp.html",
      "about.html",
      "connect.html",
      "connect-.html",
      "xconnect-a.html",
    ])
      expect(/^connect-[a-z0-9-]+\.html$/.test(p), p).toBe(false);
  });

  it("an install page shows no image but the site's own logo (no agent logos)", () => {
    for (const p of connect) {
      const html = read(p).replace(/<img src="\/logo\.svg" alt="" width="30" height="30" \/>/g, "");
      expect(html, p).not.toMatch(/<img\b|<svg\b|<picture\b/i);
      expect(html, p).not.toMatch(/background-image/i);
    }
  });

  it("an agent name never appears in a link to another site from an install page", () => {
    for (const p of connect) {
      for (const m of read(p).matchAll(/<a\b[^>]*href="(https?:[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi)) {
        const label = (m[2] ?? "").replace(/<[^>]+>/g, " ");
        expect(names.test(label) && !/levyrail\.com/.test(m[1] ?? ""), `${p}: ${m[1]}`).toBe(false);
      }
    }
  });

  it("no install page says the site or its code was made by an agent", () => {
    for (const p of connect) {
      const t = read(p)
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ");
      expect(t, p).not.toMatch(
        /\b(built|made|written|generated|powered|created|authored)\s+(with|by|using)\s+(the\s+)?(Claude|Codex|ChatGPT|Copilot)\b/i,
      );
    }
  });
});
