import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Walk 17 (C12 8039287530): display-mode rules in the ui stylesheets. jsdom applies no media
// queries, so these read the files.
const read = (f: string): string =>
  readFileSync(join(import.meta.dirname, "..", "src", "ui", f), "utf8");

const media = (css: string, query: string): string => {
  const at = css.lastIndexOf(`@media ${query}`);
  if (at < 0) return "";
  let depth = 0;
  for (let k = css.indexOf("{", at); k < css.length; k++) {
    if (css[k] === "{") depth++;
    if (css[k] === "}" && --depth === 0) return css.slice(at, k + 1);
  }
  return "";
};

describe("ui display modes", () => {
  it("forced colours keep a bar under the selected tab", () => {
    expect(media(read("tabs.css"), "(forced-colors: active)")).toMatch(
      /\.lr-tab\[aria-selected="true"\]::after\s*\{[^}]*background: CanvasText;/,
    );
  });

  it("forced colours underline the current nav item", () => {
    expect(media(read("shell.css"), "(forced-colors: active)")).toMatch(
      /\.lr-nav-link\[aria-current="page"\]\s*\{\s*text-decoration: underline;\s*text-underline-offset: 4px;/,
    );
  });

  it("on a short window the sheet body is no scroll box of its own", () => {
    expect(media(read("sheet.css"), "(max-height: 480px)")).toMatch(
      /\.lr-sheet-body\s*\{\s*flex: none;\s*overflow: visible;/,
    );
  });
});
