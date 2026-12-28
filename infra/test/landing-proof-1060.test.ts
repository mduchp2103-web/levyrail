import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// C12 8098750849 and 8145883847: from the two-column layout (1024px) to 1199px the 05 heading
// is a step smaller, so it is 4 lines, not 5 or 6.
const css = readFileSync(join(__dirname, "..", "landing", "public", "styles.css"), "utf8");

describe("05 Proof heading between 1024 and 1199px", () => {
  it("is 1.875rem from 1060 to 1199px", () => {
    expect(css).toMatch(
      /@media \(min-width: 1060px\) and \(max-width: 1199px\) \{\s*#proof h2 \{\s*font-size: 1\.875rem;\s*\}\s*\}/,
    );
  });

  it("is 1.75rem from 1024 to 1059px, with the accent on its own line", () => {
    expect(css).toMatch(
      /@media \(min-width: 1024px\) and \(max-width: 1059px\) \{\s*#proof h2 \{\s*font-size: 1\.75rem;\s*\}\s*#proof h2 \.wide-only \{\s*display: inline;\s*\}\s*\}/,
    );
  });

  it("keeps 2rem from 1060px on", () => {
    expect(css).toMatch(/@media \(min-width: 1060px\) \{[\s\S]*?#proof h2 \{\s*font-size: 2rem;/);
  });
});
