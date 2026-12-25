import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(import.meta.dirname, "..", "src", "styles.css"), "utf8");

// Walk 17: display settings. jsdom applies no media queries, so these read the stylesheet.
const blocks = (query: string): { at: number; body: string }[] => {
  const out: { at: number; body: string }[] = [];
  let from = 0;
  for (;;) {
    const at = css.indexOf(`@media ${query}`, from);
    if (at < 0) return out;
    let depth = 0;
    let end = css.indexOf("{", at);
    for (let k = end; k < css.length; k++) {
      if (css[k] === "{") depth++;
      if (css[k] === "}" && --depth === 0) {
        end = k;
        break;
      }
    }
    out.push({ at, body: css.slice(at, end + 1) });
    from = end;
  }
};

describe("display settings in styles.css", () => {
  it("reduced motion stops the mobile drawer, after the drawer's own animation", () => {
    const drawer = css.indexOf("animation: drawer-in");
    expect(drawer).toBeGreaterThan(0);
    const stop = blocks("(prefers-reduced-motion: reduce)").find((b) =>
      /\.lr-app-side:has\(nav\[data-open\]\)\s*\{\s*animation: none;/.test(b.body),
    );
    expect(stop).toBeDefined();
    expect(stop?.at).toBeGreaterThan(drawer);
  });

  it("forced colours keep a mark on the selected result, the search focus and the current settings page", () => {
    const forced = blocks("(forced-colors: active)")
      .map((b) => b.body)
      .join("\n");
    expect(forced).toMatch(
      /\.lr-palette-list li\[aria-selected="true"\]\s*\{\s*outline: 2px solid CanvasText;/,
    );
    expect(forced).toMatch(/\.lr-palette-field:focus-within\s*\{\s*outline: 2px solid Highlight;/);
    expect(forced).toMatch(
      /\.lr-settings-nav a\.go\[aria-current="page"\]\s*\{\s*text-decoration: underline;/,
    );
  });
});
