// C12 R1 (#1714): at 390 the summary row broke 2 + 1, the third card alone at half width with its
// value wrapping. On a phone (640px and below, which covers below 600px) the summary
// cards stack one per row, as Overview does.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(import.meta.dirname, "..", "src", "report.css"), "utf8").replace(
  /\/\*[^]*?\*\//g,
  "",
);

describe("report summary on a phone", () => {
  it("stacks the summary cards one per row at 640px and below", () => {
    const block = [...css.matchAll(/@media screen and \(max-width: 640px\) \{([^]*?)\n\}/g)]
      .map((m) => m[1])
      .join("\n");
    expect(block).toMatch(/\.report-summary \{\s*grid-template-columns: minmax\(0, 1fr\);/);
  });

  it("no rule puts the summary cards two to a row", () => {
    expect(css).not.toMatch(/\.report-summary \{[^}]*repeat\(2,/);
  });
});
