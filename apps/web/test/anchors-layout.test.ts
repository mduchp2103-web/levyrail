import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * At 375px the table of `/anchors` squeezed its columns until words broke ("2026-12-" / "23",
 * "Anchorin" / "g"): the table scrolls inside itself, its rows keep a width, and the day, the size
 * and the shortened root stay on one line.
 */
const css = readFileSync(join(import.meta.dirname, "..", "src", "anchors.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

describe("the /anchors table's layout", () => {
  it("scrolls inside itself and keeps its rows' width", () => {
    expect(css).toMatch(/\.anchors-page table\s*\{[^}]*overflow-x:\s*auto;/);
    expect(css).toMatch(/\.anchors-page tbody\s*\{[^}]*min-width:\s*56rem;/);
  });

  it("never breaks the day, the size or the root", () => {
    const rule = /([^{}]+)\{\s*white-space:\s*nowrap;\s*\}/.exec(css)?.[1] ?? "";
    expect(rule).toContain('.anchors-page th[scope="row"]');
    expect(rule).toContain(".anchors-page td:nth-child(3)");
    expect(rule).toContain(".anchors-page td code");
  });
});
