// R7-C6-1 (round 7, ops #5 8160883284): at 390 px the step "Your agent proposes its first action:
// Checking…" took two lines and "…: Done" one, so the list jumped 25 px up when the answer came
// (CLS 0.13 to 0.14). Each step's state now has a line of its own, under the label, so a step's
// height no longer depends on the word. jsdom lays nothing out: the rule is checked here, the
// heights in Chromium at 390 and 320 (numbers in the PR).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"),
  "utf8",
);

function rule(selector: string): string {
  const at = css.indexOf(`${selector} {`);
  expect(at, `${selector} is in styles.css`).toBeGreaterThanOrEqual(0);
  return css.slice(at, css.indexOf("}", at));
}

describe("the setup list's state words (R7-C6-1)", () => {
  it("puts each step's state on a line of its own", () => {
    expect(rule(".setup-state")).toMatch(/display:\s*block/);
  });

  it("starts the state where the step's label starts, after the mark", () => {
    expect(rule(".setup-state")).toMatch(/padding-inline-start:\s*calc\(1\.25rem \+ 0\.25em\)/);
  });

  // C12 on #2816: a linked step's 44 px link set its line's height, so its state sat about 35 px
  // under the label and an unlinked step's about 24 px. The link keeps its 44 px tap area; a
  // negative block margin takes it back out of the line, so every state sits one line under.
  it("keeps a step link's tap area out of the line's height", () => {
    const link = rule(".setup-checklist li a");
    expect(link).toMatch(/min-block-size:\s*var\(--lr-tap-target\)/);
    expect(link).toMatch(/margin-block:\s*calc\(\(1lh - var\(--lr-tap-target\)\) \/ 2\)/);
  });
});
