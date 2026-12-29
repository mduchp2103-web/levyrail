// Verified rate (coordinator 8116993404 item 2): the intro, whose last line is "This is not a
// guarantee…", keeps a gap above the card below it.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));

it("the verified rate intro keeps a space token under it", () => {
  const css = readFileSync(join(here, "../src/v3-pages.css"), "utf8").replace(/\/\*[^]*?\*\//g, "");
  const rule = /\.lr-app \.verified-rate-intro\s*\{([^}]*)\}/.exec(css);
  expect(rule?.[1]).toMatch(/margin-bottom:\s*var\(--lr-space-[4-6]\);/);
});
