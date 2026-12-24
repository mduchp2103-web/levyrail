// Second first-user walk (23/12, finding 5): on a wide screen the open Clients panel was laid in
// the top bar's row, so the bar grew to two rows, "Signed in as …" wrapped and Sign out squeezed.
// From 641px up it is a popover under the Clients button, over the page; the phone keeps its
// bottom sheet (max-width 640px, unchanged). jsdom lays nothing out: the rules are checked here,
// the layout in Chromium at 1440 (closed and open bar heights in the PR).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"),
  "utf8",
).replace(/\/\*[^]*?\*\//g, "");
const wide = [...css.matchAll(/@media \(min-width: 641px\) \{([\s\S]*?)\n\}/g)]
  .map((m) => m[1] ?? "")
  .join("\n");
const rule = (selector: string) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...wide.matchAll(new RegExp(`(?:^|\\n|,)\\s*${escaped}\\s*\\{([^}]*)\\}`, "g"))]
    .map((m) => m[1] ?? "")
    .join("\n");
};

describe("the open Clients panel on a wide screen", () => {
  it("is anchored to the picker", () => {
    expect(rule("header .client-picker")).toMatch(/position:\s*relative/);
  });

  it("opens under the button, over the page, without growing the top bar", () => {
    const sheet = rule("header .client-sheet");
    expect(sheet).toMatch(/position:\s*absolute/);
    expect(sheet).toMatch(/top:\s*100%/);
    expect(sheet).toMatch(/right:\s*0/);
    expect(sheet).toMatch(/z-index:/);
    expect(sheet).toMatch(/background:\s*var\(--card\)/);
    expect(sheet).toMatch(/max-width:/);
  });

  it("leaves the phone's bottom sheet as it is", () => {
    expect(css).toMatch(
      /@media \(max-width: 640px\)[\s\S]*header \.client-sheet \{[^}]*position: fixed;/,
    );
  });
});
