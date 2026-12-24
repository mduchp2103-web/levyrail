import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `/anchors` at 375 and 1440 (C12's review of #2047): the table is the shared one, which stacks on
 * a phone; the intro keeps a readable measure; a day, a size, a root or a date never breaks; the
 * file links, which stand alone, are 44px targets.
 */
const css = readFileSync(join(import.meta.dirname, "..", "src", "anchors.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

describe("the /anchors layout", () => {
  it("the intro is at most 70 characters wide", () => {
    expect(css).toMatch(/\.anchors-intro\s*\{\s*max-inline-size:\s*70ch;\s*\}/);
  });

  it("nothing marked nowrap breaks", () => {
    expect(css).toMatch(/\.anchors-nowrap\s*\{\s*white-space:\s*nowrap;\s*\}/);
  });

  it("the timestamp's words and its files are apart, never run together", () => {
    expect(css).toMatch(
      /\.anchors-stamp\s*\{[^}]*display:\s*flex;[^}]*column-gap:\s*var\(--lr-space-3\);/,
    );
  });

  it("each file link is at least 44px wide, and Basescan is 44px tall (C12 S4)", () => {
    expect(css).toMatch(
      /\.anchors-files a\s*\{[^}]*justify-content:\s*center;[^}]*min-inline-size:\s*44px;/,
    );
    expect(css).toMatch(
      /\.anchors-files a,\s*\.anchors-page \.anchors-scan\s*\{[^}]*min-block-size:\s*44px;/,
    );
  });

  it("each file link is a 44px target", () => {
    expect(css).toMatch(
      /\.anchors-files a,[^{]*\{[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;[^}]*min-block-size:\s*44px;/,
    );
  });
});
