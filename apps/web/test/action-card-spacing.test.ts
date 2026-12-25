// The action page's cards (C12, ops #5 8061725085 nits 3 and 4). jsdom does no layout, so the
// rules are read from styles.css; the measures were taken in Chromium at 1280 on the dev fake:
// - a content value started 16px below its key (the default `pre` margin): now on the key's line;
// - the title sat 36px above the first row (the body's 20px padding plus the default `dl` margin),
//   against a 30px step from row to row: now 20px, the body's padding alone.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(import.meta.dirname, "..", "src", "styles.css"), "utf8").replace(
  /\/\*[^]*?\*\//g,
  "",
);
const rule = (selector: string) =>
  css
    .split("}")
    .find((b) => (b.split("{")[0] ?? "").trim() === selector)
    ?.split("{")[1] ?? "";

describe("the action page's cards", () => {
  it("start their rows with no default dl margin under the title", () => {
    expect(rule(".action-card dl")).toMatch(/margin-block:\s*0\s*;/);
  });
  it("start a content value on its key's line", () => {
    expect(rule(".action-card dd > .content-field")).toMatch(/margin-block:\s*0\s*;/);
  });
});
