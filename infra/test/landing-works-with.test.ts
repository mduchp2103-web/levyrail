import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// "Works with" on the home page (ops #4 8014371788, 8014475971, 8014553583, 8014625638): an icon
// left of each name and a "See all" button on the title line, a <details> with no script. A name
// whose owner's kit was not reachable shows an icon of ours (never an imitation of the owner's
// mark); the owner's logo comes in a later PR with its source and date in the data file.
const root = resolve(import.meta.dirname, "../landing");
const index = readFileSync(resolve(root, "public/index.html"), "utf8");
const css = readFileSync(resolve(root, "public/styles.css"), "utf8");
const data = JSON.parse(readFileSync(resolve(root, "data/integrations.json"), "utf8")) as {
  home: string[];
};
const strip = (index.split("<!-- strip:start")[1]?.split("<!-- strip:end -->")[0] ?? "").replace(
  /^[^\n]*-->/,
  "",
);
const text = (s: string) =>
  s
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const items = (list: string) =>
  [...list.matchAll(/<li class="strip-item">([\s\S]*?)<\/li>/g)].map((m) => m[1] ?? "");
const block = css.slice(css.indexOf('/* "Works with": a small icon'));
const rules = block.slice(0, block.indexOf("@keyframes strip-drift"));

describe("the Works with strip on the home page", () => {
  it("the page holds exactly what the generator prints from the data file", () => {
    const printed = execFileSync("python3", [resolve(root, "data/render-strip.py")], {
      encoding: "utf8",
    });
    // prettier re-wraps the printed markup, so compare without whitespace
    const squash = (s: string) => s.replace(/\s+/g, "");
    expect(squash(strip)).toBe(squash(printed));
  });

  it("every name has a small icon with empty alternative text, and the file exists", () => {
    const first = strip.split("strip-copy")[0] ?? "";
    const lis = items(first);
    expect(lis).toHaveLength(data.home.length);
    for (const li of lis) {
      const img = /<img src="\/([^"]+)" alt="" width="18" height="18"\s*\/?>/.exec(li);
      expect(img, li).not.toBeNull();
      expect(existsSync(resolve(root, "public", img?.[1] ?? "none")), li).toBe(true);
    }
  });

  it("REST API has no owner and gets the drawn { }; no other name gets it", () => {
    const by = (name: string) =>
      items(strip.split("strip-copy")[0] ?? "").find((l) => text(l) === name) ?? "";
    expect(by("REST API")).toContain("/icon-rest-api.svg");
    const logoOf = new Map(
      (
        JSON.parse(readFileSync(resolve(root, "data/integrations.json"), "utf8")) as {
          rows: { items: { name: string; logo: { file: string } | null }[] }[];
        }
      ).rows
        .flatMap((r) => r.items)
        .map((i) => [i.name, i.logo?.file] as const),
    );
    const drawn: string[] = [];
    for (const n of data.home) {
      const src = /<img src="([^"]+)"/.exec(by(n))?.[1] ?? "";
      const logo = logoOf.get(n);
      if (logo) expect(src, n).toBe(`/${logo}`);
      else {
        expect(src, n).toMatch(/^\/icon-[a-z-]+\.svg$/);
        drawn.push(src);
      }
    }
    expect(new Set(drawn).size, "no two drawings are the same").toBe(drawn.length);
    expect(drawn).not.toContain("/icon-integration.svg");
    for (const src of drawn)
      expect(readFileSync(resolve(root, `public${src}`), "utf8")).not.toMatch(
        /<(image|text|script)\b|href=|font/,
      );
  });

  it("'See all' is a <details> on the same title row, with the same names once more, and no script", () => {
    const details = /<details class="strip-all-d">([\s\S]*?)<\/details>/.exec(strip)?.[1] ?? "";
    expect(details).toMatch(/<summary>[\s\S]*See all[\s\S]*Show less[\s\S]*<\/summary>/);
    expect(details).not.toMatch(/\bopen\b/); // closed until a tap
    const all = items(/<ul class="strip-all"[^>]*>([\s\S]*)<\/ul>/.exec(details)?.[1] ?? "").map(
      text,
    );
    expect(all).toEqual(data.home);
    expect(strip).not.toMatch(/<script|onclick/);
    // the moving copy stays hidden from a screen reader, so a name is read once in each state
    expect(strip).toMatch(/<ul class="strip-track strip-copy" aria-hidden="true"/);
  });

  it("the button is a 44px target on the title line; the open list replaces the strip; reduced motion hides it", () => {
    expect(rules).toMatch(/\.strip-title\s*\{[^}]*min-height:\s*44px/);
    expect(rules).toMatch(
      /\.strip-all-d summary\s*\{[^}]*position:\s*absolute[^}]*top:\s*0[^}]*right:\s*0/,
    );
    expect(rules).toMatch(/\.strip-all-d summary\s*\{[^}]*min-height:\s*44px/);
    expect(rules).toMatch(
      /\.strip:has\(\.strip-all-d\[open\]\) \.strip-view\s*\{\s*display:\s*none/,
    );
    expect(rules).toMatch(/\.strip-all\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(rules).not.toMatch(/animation|transition/); // the open list stands still
    expect(rules).toMatch(
      /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.strip-all-d\s*\{\s*display:\s*none/,
    );
  });

  it("claims nothing about the owners: no partner or official, and the ownership note only with a real logo", () => {
    expect(text(strip)).not.toMatch(/partner|trusted by|official|certified/i);
    const logos = (
      JSON.parse(readFileSync(resolve(root, "data/integrations.json"), "utf8")) as {
        rows: { items: { name: string; logo: unknown }[] }[];
      }
    ).rows
      .flatMap((r) => r.items)
      .filter((i) => data.home.includes(i.name) && i.logo !== null);
    expect(
      text(strip).includes(
        "Notion, n8n, MCP, Python and LangChain are marks of their owners. No endorsement implied.",
      ),
    ).toBe(logos.length > 0);
  });
});
