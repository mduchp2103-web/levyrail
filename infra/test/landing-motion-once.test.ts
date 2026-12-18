// The landing's demos play once (C12's motion rule, ops #4 7821321957 point 3): no animation
// loops, and every card, chip and badge ends lit, so nothing stays dimmed below contrast.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(__dirname, "..", "landing", "public", "styles.css"), "utf8");

function keyframes(name: string): string {
  const start = css.indexOf(`@keyframes ${name} {`);
  expect(start, name).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let i = css.indexOf("{", start); i < css.length; i++) {
    if (css[i] === "{") depth++;
    if (css[i] === "}" && --depth === 0) return css.slice(start, i + 1);
  }
  throw new Error(`unclosed @keyframes ${name}`);
}

describe("landing motion", () => {
  it("never loops", () => {
    expect(css).not.toMatch(/\binfinite\b/);
    expect(css).not.toMatch(/animation-iteration-count:\s*(?!1\b)/);
  });

  it("ends every reveal lit, at full opacity", () => {
    for (const name of ["lit1", "lit2", "lit3", "lit4", "stamp", "show1", "show2", "show3"]) {
      const block = keyframes(name);
      const last = block.slice(block.lastIndexOf("%"));
      expect(block, name).toMatch(/100% \{/);
      expect(last, name).toMatch(/opacity: 1;/);
    }
  });

  it("keeps each demo animation to one pass that holds its end state", () => {
    const uses = css.match(/animation: \w+ [^;]+;/g) ?? [];
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses.filter((x) => /\b(lit\d|stamp|show\d|dots|press)\b/.test(x))) {
      expect(u).toMatch(/ 1 both;$/);
    }
  });
});
