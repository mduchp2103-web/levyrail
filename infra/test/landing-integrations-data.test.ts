// One data file for the integration labels (infra/landing/data/integrations.json, ops #4 Brief 79,
// 23/12 20:13, and the home page pass): the home page shows one row of the names in "home", without
// labels, and links to /integrations for them; Live always has
// evidence of a real run; a logo has its file, its official source and the date it was taken; no
// trust mark, no "partner". Two-tenant data: N/A (static text).
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

interface Item {
  name: string;
  label: string;
  evidence: string | null;
  logo: { file: string; source: string; retrieved: string } | null;
  checks: string;
  guide?: string;
}
interface Data {
  labels: string[];
  home: string[];
  rows: { id: string; title: string; items: Item[] }[];
}

const root = resolve(import.meta.dirname, "../landing");
const data = JSON.parse(readFileSync(resolve(root, "data/integrations.json"), "utf8")) as Data;
const index = readFileSync(resolve(root, "public/index.html"), "utf8");
const strip = index.split("<!-- strip:start")[1]?.split("<!-- strip:end -->")[0] ?? "";
const items = data.rows.flatMap((r) => r.items);
const clean = (s: string) =>
  s
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

describe("integrations data", () => {
  it("every label is one of the five, and every Live has evidence of a real run", () => {
    expect(data.labels).toEqual(["Live", "Beta", "At launch", "Guide", "Coming soon", "Later"]);
    for (const i of items) {
      expect(data.labels, i.name).toContain(i.label);
      if (i.label === "Live") expect(i.evidence?.trim() ?? "", i.name).not.toBe("");
    }
  });

  it("anchoring stays Coming soon until it has evidence; Solana is Later", () => {
    const by = (n: string) => items.find((i) => i.name === n);
    for (const n of ["Base", "EU time stamp (eIDAS)"])
      if (by(n)?.evidence == null) expect(by(n)?.label, n).toMatch(/^(At launch|Coming soon)$/);
    expect(by("Solana")?.label).toBe("Later");
  });

  it("a logo has its file, an https source and a date; no trust mark or EU flag", () => {
    for (const i of items) {
      if (i.logo === null) continue;
      expect(existsSync(resolve(root, "public", i.logo.file)), i.name).toBe(true);
      expect(i.logo.source, i.name).toMatch(/^https:\/\//);
      expect(i.logo.retrieved, i.name).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(i.logo.file, i.name).not.toMatch(/eu|trust|flag/i);
    }
    expect(items.find((i) => i.name.startsWith("EU time stamp"))?.logo).toBeNull();
  });

  it("the home page shows one row: the names in home, in order, each in the file, without labels", () => {
    for (const n of data.home)
      expect(
        items.map((i) => i.name),
        n,
      ).toContain(n);
    const view = strip.split("strip-copy")[0] ?? "";
    const shown = [...view.matchAll(/<li class="strip-item"[\s\S]*?<\/li>/g)].map((m) =>
      clean(m[0]),
    );
    expect(shown).toEqual(data.home);
    expect(strip.match(/class="strip-track/g)).toHaveLength(2); // one row and its moving copy
    for (const l of data.labels) expect(clean(strip), l).not.toContain(l);
    expect(index).toContain('<a href="/integrations">See where each integration stands');
  });

  it("says no partner, endorsement or trust claim, and notes ownership when a logo is shown", () => {
    expect(clean(strip)).not.toMatch(/partner|trusted by|official|certified/i);
    if (items.some((i) => i.logo !== null))
      expect(clean(strip)).toContain(
        "Notion, n8n, MCP, Python and LangChain are marks of their owners. No endorsement implied.",
      );
    expect(clean(index)).not.toContain("Already have your own agents?");
  });
});
