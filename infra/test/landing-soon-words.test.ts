import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// C9 8136297250: a "Coming soon" card must not say, in the present tense, that Levyrail already
// checks that source.
const html = readFileSync(join(__dirname, "..", "landing", "public", "integrations.html"), "utf8");
const soonCards = [
  ...html.matchAll(/<li class="card ints-card" data-label="coming-soon">([\s\S]*?)<\/li>/g),
].map((m) => m[1] ?? "");

describe("integrations: coming-soon cards speak of the future", () => {
  it("there are coming-soon cards to read", () => {
    expect(soonCards.length).toBeGreaterThan(0);
  });

  it.each(soonCards.map((c) => [/<h3>([^<]*)<\/h3>/.exec(c)?.[1] ?? "?", c]))(
    "%s: no present-tense 'Levyrail checks'",
    (_name, card) => {
      expect(card).not.toMatch(/Levyrail\s+checks\b/);
      expect(card).toMatch(/Levyrail\s+will\s+check\b/);
    },
  );
});
