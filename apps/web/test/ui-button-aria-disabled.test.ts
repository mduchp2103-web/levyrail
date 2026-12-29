import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * A button that is aria-disabled but not busy looks unavailable (C12, #2222 8059687157): "Keep it"
 * while a withdrawal is out stays focusable, so it cannot use `:disabled`, and the busy style
 * keeps full colour.
 */
describe("ui.css: aria-disabled buttons", () => {
  const css = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "src", "ui", "ui.css"),
    "utf8",
  ).replace(/\s+/g, " ");

  it("dims an aria-disabled button that is not busy, with a not-allowed cursor", () => {
    expect(css).toContain(
      '.lr-btn.lr-btn[aria-disabled="true"]:not([aria-busy="true"]) { opacity: 0.55; cursor: not-allowed; }',
    );
  });
});
