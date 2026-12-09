import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");

/** The cells of the "Approval add-ons" column (the third) of the home page's comparison. */
function approvalAddOns(): string[] {
  const table = /id="compare"[^]*?<\/table>/.exec(read("index.html"))?.[0] ?? "";
  return [...table.matchAll(/<tr\b[^>]*>([^]*?)<\/tr>/g)]
    .map((row) =>
      [...(row[1] ?? "").matchAll(/<td\b[^>]*>([^]*?)<\/td>/g)].map((c) =>
        (c[1] ?? "").replace(/<[^>]*>/g, "").trim(),
      ),
    )
    .filter((cells) => cells.length === 4)
    .map((cells) => cells[2] ?? "");
}

// Other people's tools vary: the home page says "Rarely", as the comparison page does, never a
// flat "No" about a whole category (C6, #278 7546687091).
describe("the home page's comparison speaks of other tools as the comparison page does", () => {
  it('no flat "No" in the Approval add-ons column', () => {
    const cells = approvalAddOns();
    expect(cells.length).toBeGreaterThan(3);
    expect(cells).not.toContain("No");
    expect(cells).toContain("Rarely");
  });
});
