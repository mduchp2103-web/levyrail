import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The Webhooks page is a grid whose gap spaces its parts; its children carry no margin of their own,
 * so the title and the first paragraph sit one gap apart (a first-run walk at 375 found 56px).
 */
const css = readFileSync(join(import.meta.dirname, "..", "src", "webhooks.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

describe("the Webhooks page's spacing", () => {
  it("is a grid with a gap, and its direct children have no margin", () => {
    expect(css).toMatch(/\.webhooks\s*\{[^}]*display:\s*grid;[^}]*gap:\s*var\(--lr-space-6\);/);
    expect(css).toMatch(/\.webhooks\s*>\s*\*\s*\{\s*margin:\s*0;\s*\}/);
  });
});
