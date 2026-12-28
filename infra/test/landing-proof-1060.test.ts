import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// C12 8098750849: from 1060px to 1199px the 05 heading is one step smaller, so it is 4 lines, not 5.
const css = readFileSync(join(__dirname, "..", "landing", "public", "styles.css"), "utf8");

describe("05 Proof heading between 1060 and 1199px", () => {
  it("is 1.875rem in that range only", () => {
    const block =
      /@media \(min-width: 1060px\) and \(max-width: 1199px\) \{\s*#proof h2 \{\s*font-size: 1\.875rem;\s*\}\s*\}/;
    expect(css).toMatch(block);
  });

  it("keeps 2rem from 1060px on", () => {
    expect(css).toMatch(/@media \(min-width: 1060px\) \{[\s\S]*?#proof h2 \{\s*font-size: 2rem;/);
  });
});
