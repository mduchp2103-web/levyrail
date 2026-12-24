import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Walk 17 (W17-6) and C12 8039287530 (one look for both navs). jsdom applies no media queries.
const css = readFileSync(join(import.meta.dirname, "..", "src", "styles.css"), "utf8");

const media = (query: string): string[] => {
  const out: string[] = [];
  let from = 0;
  for (;;) {
    const at = css.indexOf(`@media ${query}`, from);
    if (at < 0) return out;
    let depth = 0;
    let k = css.indexOf("{", at);
    for (; k < css.length; k++) {
      if (css[k] === "{") depth++;
      if (css[k] === "}" && --depth === 0) break;
    }
    out.push(css.slice(at, k + 1));
    from = k;
  }
};

describe("Ctrl+K and the settings nav", () => {
  it("on a short window the search takes the window less a small margin", () => {
    expect(media("(max-height: 480px)").join("\n")).toMatch(
      /\.lr-palette\s*\{\s*max-height: calc\(100dvh - 2rem\);\s*margin: 1rem auto auto;/,
    );
  });

  it("in forced colours the current settings page is underlined like the main nav", () => {
    expect(media("(forced-colors: active)").join("\n")).toMatch(
      /\.lr-settings-nav a\.go\[aria-current="page"\]\s*\{\s*text-decoration: underline;\s*text-underline-offset: 4px;/,
    );
  });
});
