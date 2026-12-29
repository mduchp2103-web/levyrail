import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Round 6, R6-12d (C12, ops #2 8134095469): on a 320 px phone, or a 1280 screen at 400% zoom,
 * "Approve this version" and Reject did not fit side by side; the row is pushed to the end, so
 * Reject's start and icon fell off the left edge (x −32..68). Measured in Chromium, it still
 * clipped at 360 px. Below 380 px the two stack: Approve first, Reject under it, both the full
 * width. jsdom has no layout, so this pins the rule; the PR gives the measures.
 */
const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "..", "src", "styles.css"),
  "utf8",
);

describe("R6-12d: the decision bar on a narrow phone", () => {
  it("below 380 px the buttons stack, Approve first, each the full width", () => {
    const block = /@media \(max-width: 379px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    const rule = (sel: string) =>
      new RegExp(`${sel.replace(/[.>]/g, (c) => `\\${c}`)} \\{([^}]*)\\}`).exec(block)?.[1] ?? "";
    expect(rule(".decision-buttons")).toContain("flex-direction: column;");
    expect(rule(".decision-buttons > button")).toContain("inline-size: 100%;");
    // After the 640 px rules, so it wins over their row-reverse at the same specificity.
    expect(css.indexOf("@media (max-width: 379px)")).toBeGreaterThan(
      css.indexOf("A phone's bar: the version line"),
    );
  });
});
