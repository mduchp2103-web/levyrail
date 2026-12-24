// /integrations as cards (ops #4 Brief 79 item 5, 23/12 20:13 branch B): every item of the shared
// data file (infra/landing/data/integrations.json) appears, with the same name and label, grouped
// by row and in order; each guide link is a page; the "Need another tool? Tell us" box leads to the
// early access form. Two-tenant data: N/A (static text).
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

interface Item {
  name: string;
  label: string;
  checks: string;
  guide?: string;
}
interface Data {
  rows: { id: string; title: string; items: Item[] }[];
}

const root = resolve(import.meta.dirname, "../landing");
const data = JSON.parse(readFileSync(resolve(root, "data/integrations.json"), "utf8")) as Data;
const html = readFileSync(resolve(root, "public/integrations.html"), "utf8");
const cards = html.split("<!-- cards:start")[1]?.split("<!-- cards:end -->")[0] ?? "";
const clean = (s: string) =>
  s
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();

describe("/integrations: cards from the shared data file", () => {
  it("shows each row as a group, with its title, in the file's order", () => {
    const groups = [...cards.matchAll(/<section class="ints-group" id="int-([a-z]+)"/g)].map(
      (m) => m[1],
    );
    expect(groups).toEqual(data.rows.map((r) => r.id));
    for (const row of data.rows)
      expect(cards, row.id).toContain(`<h2 id="int-${row.id}-h">${row.title}</h2>`);
  });

  it("shows every item with its name, label and sentence, in order", () => {
    for (const row of data.rows) {
      const part =
        cards.split(`id="int-${row.id}"`)[1]?.split('<section class="ints-group"')[0] ?? "";
      const shown = [...part.matchAll(/<li class="card ints-card"[\s\S]*?<\/li>/g)].map(
        (m) => m[0],
      );
      expect(shown.length, row.id).toBe(row.items.length);
      row.items.forEach((item, i) => {
        const card = shown[i] ?? "";
        expect(clean(/<h3>[\s\S]*?<\/h3>/.exec(card)?.[0] ?? ""), item.name).toBe(item.name);
        expect(clean(/<span class="tag ints-tag">[\s\S]*?<\/span>/.exec(card)?.[0] ?? "")).toBe(
          item.label,
        );
        expect(clean(card), item.name).toContain(item.checks);
      });
    }
  });

  it("links each guide that exists, and every guide link is a page", () => {
    for (const item of data.rows.flatMap((r) => r.items)) {
      if (item.guide === undefined) continue;
      expect(cards, item.name).toContain(`href="${item.guide}"`);
      expect(existsSync(resolve(root, "public", `${item.guide.slice(1)}.html`)), item.guide).toBe(
        true,
      );
    }
  });

  it("ends with a 'Need another tool? Tell us' box that leads to the early access form", () => {
    const ask =
      /<div class="card ints-ask" id="ask">[\s\S]*?<\/div>\s*<\/div>/.exec(html)?.[0] ?? "";
    expect(clean(ask)).toContain("Need another tool? Tell us");
    expect(ask).toContain('href="/early-access"');
    expect(ask).toContain('href="mailto:dev@levyrail.com"');
  });

  it("makes no partner, endorsement or trust claim", () => {
    expect(clean(html)).not.toMatch(/partner|trusted by|official|certified|compliant/i);
    expect(html).not.toMatch(/eu-flag|trust-mark|trustmark/i);
  });

  it("every card has a 28px mark, and the MCP mark's link is a 44px tap target (C12 S1)", () => {
    const items = cards.match(/<li class="card ints-card"/g) ?? [];
    const marks =
      cards.match(/<img\s+src="\/[^"]+"\s+alt=""\s+width="28"\s+height="28"\s*\/>/g) ?? [];
    expect(items.length).toBeGreaterThanOrEqual(20);
    expect(marks).toHaveLength(items.length);
    const css = readFileSync(resolve(root, "public/styles.css"), "utf8");
    const rule = /\n\.ints-mark \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/min-inline-size: 44px;/);
    expect(rule).toMatch(/min-block-size: 44px;/);
    expect(cards).toMatch(/<a\s+class="ints-mark"\s+href="https:\/\/modelcontextprotocol\.io"/);
  });

  it("no card shows the placeholder mark, and no two cards in a section share one (ops #4 8038754008)", () => {
    const sections = cards.split(/<h2\b/).slice(1);
    expect(sections.length).toBeGreaterThanOrEqual(3);
    for (const section of sections) {
      const marks = [...section.matchAll(/<img\s+src="(\/[^"]+)"/g)].map((m) => m[1]);
      expect(marks.length).toBeGreaterThan(0);
      expect(new Set(marks).size, marks.join(" ")).toBe(marks.length);
    }
    expect(cards).not.toContain("/icon-integration.svg");
  });
});
