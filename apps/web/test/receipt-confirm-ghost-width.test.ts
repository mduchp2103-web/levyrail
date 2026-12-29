import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * On a phone the confirmations card stacks each row, and its bordered button ("Send a
 * confirmation link") takes the full width. The ghost "Withdraw" keeps its own width: with no
 * edge, a full-width ghost button reads as loose centred text (C12 on #2220).
 */
const css = readFileSync(join(import.meta.dirname, "..", "src", "styles.css"), "utf8");

/** The body of the narrow-screen block that holds the card's rules. */
function narrowBlock(): string {
  const at = css.indexOf("@media (max-width: 640px) {\n  .lr-confirm-row {");
  expect(at).toBeGreaterThan(-1);
  const end = css.indexOf("\n}\n", at);
  return css.slice(at, end);
}

describe("the card's buttons on a narrow screen", () => {
  it("the bordered button stays full width", () => {
    expect(narrowBlock()).toMatch(/\.lr-confirm-action \.lr-btn \{\s*width: 100%;/);
  });

  it("the ghost button keeps its own width, and the rule comes after the full-width one", () => {
    const block = narrowBlock();
    const full = block.indexOf(".lr-confirm-action .lr-btn {");
    const ghost = block.indexOf(".lr-confirm-action .lr-btn--ghost {");
    expect(ghost).toBeGreaterThan(full);
    expect(block.slice(ghost, block.indexOf("}", ghost))).toMatch(/width:\s*auto;/);
  });
});
