import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (name: string) => readFileSync(resolve(dir, name), "utf8");

// Wide tables keep `min-width: 720px` and scroll; a three-column comparison must fit a 390px phone
// so the Levyrail column is seen without scrolling (C6, #278 7546188112).
describe("a narrow table fits a phone", () => {
  it("the stylesheet lets a .narrow table shrink to the screen", () => {
    expect(read("styles.css")).toMatch(/\.table-wrap\.narrow table\s*\{\s*min-width:\s*0;?\s*\}/);
  });

  it("the comparison page uses it", () => {
    expect(read("levyrail-vs-approval-tools.html")).toContain('<div class="table-wrap narrow">');
  });
});
