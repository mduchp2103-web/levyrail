// The pinned "Usage and kill switch" row covers the nav's focus-ring padding: sticking at bottom 0
// left a 4px strip open under it, and the scrolling list showed through (C5, ops #4 7843930005;
// measured 4px at 800×900 and 1440×700 before, 0 after).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(import.meta.dirname, "..", "src", "ui", "shell.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);
const rule = (selector: string) =>
  new RegExp(`${selector.replace(/[.]/g, "\\.")} \\{([^}]*)\\}`).exec(css)?.[1] ?? "";

describe("the pinned nav row covers the nav's padding strip", () => {
  it("the nav keeps its focus-ring padding", () => {
    expect(rule(".lr-sidebar-nav")).toMatch(/padding:\s*var\(--lr-space-1\)/);
  });

  it("the row sticks one padding below the content edge and fills that strip itself", () => {
    const pinned = rule(".lr-nav-pinned");
    expect(pinned).toMatch(/position:\s*sticky/);
    expect(pinned).toMatch(/bottom:\s*calc\(-1 \* var\(--lr-space-1\)\)/);
    expect(pinned).toMatch(/padding-bottom:\s*var\(--lr-space-1\)/);
    expect(pinned).toMatch(/background:\s*var\(--lr-color-surface\)/);
  });
});
