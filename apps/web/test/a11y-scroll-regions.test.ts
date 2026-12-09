import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "src");
const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => f.endsWith(".tsx"));
const text = new Map(files.map((f) => [f, readFileSync(join(SRC, f), "utf8")]));

/**
 * Every opening tag of `name` with the file it is in. A tag ends at the first `>` outside braces
 * and quotes, so an attribute such as `onClick={() => x}` does not cut it short.
 */
function openingTags(source: string, name: string): string[] {
  const found: string[] = [];
  for (const m of source.matchAll(new RegExp(`<${name}\\b`, "g"))) {
    let depth = 0;
    let quote: string | null = null;
    for (let i = m.index + name.length + 1; i < source.length; i++) {
      const c = source[i];
      if (quote !== null) {
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "{") depth++;
      else if (c === "}") depth--;
      else if (c === ">" && depth === 0) {
        found.push(source.slice(m.index, i + 1));
        break;
      }
    }
  }
  return found;
}

/** Why a scrollable tag in `source` fails, or null if it can be reached and has a name. */
function problem(source: string, tag: string, name: string): string | null {
  if (!/\btabIndex=\{0\}/.test(tag)) return "no tabIndex={0}";
  if (name === "pre" && !/\brole="(region|group)"/.test(tag)) return 'no role="region"';
  const label = /\baria-label=(?:"([^"]*)"|\{([^}]*)\})/.exec(tag);
  if (label !== null) return (label[1] ?? label[2] ?? "").trim() === "" ? "empty aria-label" : null;
  const by = /\baria-labelledby=(?:"([^"]+)"|\{([^}]+)\})/.exec(tag);
  if (by === null) return "no aria-label or aria-labelledby";
  if (by[1] !== undefined && !source.includes(`id="${by[1]}"`)) return `no id="${by[1]}"`;
  return null;
}

// A table or code block can scroll sideways (styles.css: overflow-x auto). A keyboard user can
// scroll it only if it takes focus, and a focusable region needs a name (axe:
// scrollable-region-focusable; WCAG 2.1.1). A <pre> has no role of its own, so a name on it counts
// only with a role (ARIA 1.2: naming is prohibited on generic).
describe("scrollable regions can be reached and scrolled from the keyboard", () => {
  it.each(["table", "pre"])("every <%s> in src takes focus and has a name", (name) => {
    const found = files.flatMap((f) =>
      openingTags(text.get(f) ?? "", name).map((tag) => ({ f, tag })),
    );
    expect(found.length).toBeGreaterThan(0);
    const bad = found
      .map(({ f, tag }) => ({
        file: relative(SRC, join(SRC, f)),
        tag,
        why: problem(text.get(f) ?? "", tag, name),
      }))
      .filter((b) => b.why !== null);
    expect(bad).toEqual([]);
  });

  it("the scan reads past arrow functions and catches the weak cases", () => {
    expect(openingTags("<table onClick={() => go()} tabIndex={0}>", "table")).toEqual([
      "<table onClick={() => go()} tabIndex={0}>",
    ]);
    const src = '<h2 id="cost">Cost</h2>';
    expect(problem(src, '<table tabIndex={0} aria-labelledby="cost">', "table")).toBeNull();
    expect(problem(src, '<table tabIndex={0} aria-labelledby="typo">', "table")).toBe(
      'no id="typo"',
    );
    expect(problem(src, '<table tabIndex={0} aria-label="">', "table")).toBe("empty aria-label");
    expect(problem(src, '<table tabIndex={-1} aria-label="x">', "table")).toBe("no tabIndex={0}");
    expect(problem(src, '<pre tabIndex={0} aria-label="x">', "pre")).toBe('no role="region"');
    expect(problem(src, '<pre role="region" tabIndex={0} aria-label="x">', "pre")).toBeNull();
  });
});
