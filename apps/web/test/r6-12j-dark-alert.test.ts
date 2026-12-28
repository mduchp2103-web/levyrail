// R6-12j (C12, round 6, high): every [role="alert"] had a fixed light background (#fbeee8), so in
// dark mode its light text stood at 1.03:1. Its background is the danger-soft token, which the
// dark theme sets dark; the text keeps the page's colour in both themes.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const read = (f: string) =>
  readFileSync(join(here, "../src", f), "utf8").replace(/\/\*[^]*?\*\//g, "");

it("an alert's background is the danger-soft token, not a fixed colour", () => {
  const rule = /\[role="alert"\]\s*\{([^}]*)\}/.exec(read("styles.css"))?.[1] ?? "";
  expect(rule).toMatch(/background:\s*var\(--lr-color-danger-soft\);/);
  expect(rule).not.toMatch(/#[0-9a-f]{3,6}/i);
});

it("the dark theme sets danger-soft to a dark tint", () => {
  const tokens = read("design/tokens.css");
  const dark = tokens.slice(tokens.indexOf("--lr-color-danger-soft", tokens.indexOf("dark")));
  const value = /--lr-color-danger-soft:\s*#([0-9a-f]{6})/i.exec(dark)?.[1] ?? "ffffff";
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(value.slice(i, i + 2), 16));
  expect(Math.max(r ?? 255, g ?? 255, b ?? 255)).toBeLessThan(0x60);
});
