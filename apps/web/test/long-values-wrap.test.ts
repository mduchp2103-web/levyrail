import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(import.meta.dirname, "..", "src", "styles.css"), "utf8").replace(
  /\/\*[^]*?\*\//g,
  "",
);
/** The declarations of every rule whose whole selector is `selector`, joined. */
const rules = (selector: string) =>
  css
    .split("}")
    .filter((block) => (block.split("{").at(-2) ?? block.split("{")[0] ?? "").trim() === selector)
    .map((block) => block.split("{").at(-1) ?? "")
    .join(";");

// A snapshot hash (64 characters) or an action id has no place to break. On a 375px phone it
// widened the action page and the receipt until the whole page scrolled sideways (a11y sweep
// 9/12). Grid columns may shrink below their content, and such values break instead.
describe("long values wrap instead of widening the page", () => {
  it("every column of a field list may shrink below its longest value", () => {
    const dl = rules("dl");
    expect(dl).toMatch(/grid-template-columns:\s*fit-content\(40%\) minmax\(0, 1fr\)/);
    expect(dl).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\)/); // the phone layout
  });

  it("a value breaks anywhere, and running text breaks a word that does not fit", () => {
    expect(rules("dd")).toMatch(/overflow-wrap:\s*anywhere/);
    expect(rules("body")).toMatch(/overflow-wrap:\s*break-word/);
  });

  // Review at 8f19e616: the agent names its content's fields; a 100-character name in a
  // `max-content` column squeezed the value beside it to 0px on a wide screen.
  it("a long field name wraps and leaves room for its value", () => {
    expect(rules("dl")).not.toMatch(/grid-template-columns:\s*max-content\b/);
    expect(rules("dt")).toMatch(/overflow-wrap:\s*anywhere/);
  });
});
