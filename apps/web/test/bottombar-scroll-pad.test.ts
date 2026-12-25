// Walk 10, finding 3: on a phone the fixed bottom bar (56px, plus the safe area) covered a control
// that Tab or focus scrolled into view. The page now keeps that much room at its foot while the
// bar shows (up to 768px), and only there.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(import.meta.dirname, "..", "src", "styles.css"), "utf8");

/** The body of the first `@media (max-width: 768px)` block that styles the bottom bar. */
function phoneBlock(): string {
  const start = css.indexOf("@media (max-width: 768px) {\n  .lr-bottombar {");
  expect(start).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = css.indexOf("{", start); i < css.length; i++) {
    if (css[i] === "{") depth++;
    if (css[i] === "}" && --depth === 0) return css.slice(start, i);
  }
  throw new Error("unclosed block");
}

describe("the phone's bottom bar never covers what has the focus", () => {
  it("the page keeps the bar's height, border and safe area as scroll padding", () => {
    const rule = /html\s*\{\s*scroll-padding-block-end:\s*calc\(([^;]+)\);\s*\}/.exec(phoneBlock());
    expect(rule?.[1]).toMatch(/56px/);
    expect(rule?.[1]).toMatch(/1px/);
    expect(rule?.[1]).toMatch(/env\(safe-area-inset-bottom\)/);
  });

  it("only while the bar shows: no root scroll padding outside that block", () => {
    const outside = css.replace(phoneBlock(), "");
    expect(outside).not.toMatch(/(^|\n)\s*html\s*\{[^}]*scroll-padding-block-end/);
  });
});
