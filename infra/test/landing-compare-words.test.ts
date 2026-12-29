import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");

/** The cells of the "Approval add-ons" column (the third) of the comparison on /compare. */
function approvalAddOns(): string[] {
  const table = /id="compare"[^]*?<\/table>/.exec(read("compare.html"))?.[0] ?? "";
  return [...table.matchAll(/<tr\b[^>]*>([^]*?)<\/tr>/g)]
    .map((row) =>
      [...(row[1] ?? "").matchAll(/<td\b[^>]*>([^]*?)<\/td>/g)].map((c) =>
        (c[1] ?? "").replace(/<[^>]*>/g, "").trim(),
      ),
    )
    .filter((cells) => cells.length === 4)
    .map((cells) => cells[2] ?? "");
}

// Other people's tools vary: the comparison on /compare says "Rarely", never a flat "No" about a
// whole category (C6, #278 7546687091; the table moved from the home page, rule 9 8086496547).
describe("the comparison on /compare speaks of other tools as the comparison page does", () => {
  it('no flat "No" in the Approval add-ons column', () => {
    const cells = approvalAddOns();
    expect(cells.length).toBeGreaterThan(3);
    expect(cells).not.toContain("No");
    expect(cells).toContain("Rarely");
  });
});
