// The policy column's words stay on one line: "Asked a person" wrapped in its narrow column at
// 1440 px (C12 nit on #1754).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(import.meta.dirname, "..", "src", "report.css"), "utf8");
const tsx = readFileSync(join(import.meta.dirname, "..", "src", "Report.tsx"), "utf8");

describe("the report's policy column", () => {
  it("wraps its words in a span that does not wrap", () => {
    expect(tsx).toMatch(/<span className="report-policy">\{POLICY_WORDS\[/);
    expect(css).toMatch(/\.report-policy\s*\{\s*white-space:\s*nowrap;\s*\}/);
  });
});
