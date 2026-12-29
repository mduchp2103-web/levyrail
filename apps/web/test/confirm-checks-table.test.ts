// The Checks table of /confirm (C12 N1, levyrail-ops #5 8076250494). jsdom does no layout, so the
// rules are read from confirm-page.css; C12 measured them in Chromium at 390 and 1280:
// - the global `table` rule (styles.css) makes every table a fit-content block, so the rows kept
//   their content width and their lines stopped about 70 px short of the card at 1280;
// - a check name is `<code>`, which breaks anywhere, so at 390 "rest_readback" broke mid-word.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(
  join(import.meta.dirname, "..", "src", "confirm-page.css"),
  "utf8",
).replace(/\/\*[^]*?\*\//g, "");
/** Every declaration block of one exact selector, joined. */
const rule = (selector: string) =>
  css
    .split("}")
    .filter((b) => (b.split("{")[0] ?? "").trim() === selector)
    .map((b) => b.split("{")[1] ?? "")
    .join(";");

describe("the Checks table of /confirm", () => {
  it("is a real table as wide as the card, so its row lines reach the edge", () => {
    expect(rule(".confirm-checks")).toMatch(/display:\s*table\s*;/);
    expect(rule(".confirm-checks")).toMatch(/inline-size:\s*100%\s*;/);
  });
  it("drops the frame of the global table rule, like the list above it", () => {
    expect(rule(".confirm-checks")).toMatch(/border:\s*0\s*;/);
    expect(rule(".confirm-checks")).toMatch(/margin:\s*0\s*;/);
  });
  it("keeps a check name whole rather than breaking it mid-word", () => {
    expect(rule(".confirm-checks td:first-child code")).toMatch(/overflow-wrap:\s*normal\s*;/);
  });
  it("lets a check name break again only on the narrowest screens, so 320 px never scrolls", () => {
    // C7 S1 (#2477 8076924724): whole names made the table wider than a 320 px card (WCAG 1.4.10).
    const narrow = /@media\s*\(max-width:\s*22\.5em\)\s*\{([^]*?)\}\s*\}/.exec(css)?.[1] ?? "";
    expect(narrow).toMatch(
      /\.confirm-checks td:first-child code\s*\{[^}]*overflow-wrap:\s*anywhere\s*;/,
    );
  });
  it("starts its caption at the start, as the other tables do", () => {
    expect(rule(".confirm-checks caption")).toMatch(/text-align:\s*start\s*;/);
  });
});
