import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * R6-12e (C12 8148813015; WCAG 1.4.10): at 200% zoom on a 1280×720 laptop (640×360 CSS px) the
 * top bar, the decision bar and the phone's bottom bar covered 62% of the action page, and 87% at
 * 400% (320×180). On a screen at most 480 px high the decision bar and the bottom bar stay in the
 * page flow, so nothing reserves room for them: their height, the page's padding and the scroll
 * padding drop back. jsdom has no layout; the rule is pinned here, measured in Chromium on the PR.
 */
const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"),
  "utf8",
);

const block = (() => {
  const at = css.lastIndexOf("@media (max-height: 480px)");
  expect(at).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = css.indexOf("{", at); i < css.length; i++) {
    if (css[i] === "{") depth++;
    if (css[i] === "}" && --depth === 0) return css.slice(at, i + 1);
  }
  throw new Error("unclosed");
})();
const rule = (selector: string) => {
  const m = new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\:]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(
    block,
  );
  return m?.[1] ?? "";
};

describe("R6-12e: on a short screen, the bars stay in the page flow", () => {
  it("the decision bar and the bottom bar are not fixed or sticky", () => {
    expect(rule(".decision-bar")).toMatch(/position:\s*static;/);
    expect(rule(".lr-bottombar")).toMatch(/position:\s*static;/);
  });

  it("nothing keeps room for them", () => {
    expect(rule(":root:root")).toMatch(/--lr-bottombar-height:\s*0px;/);
    expect(rule(".lr-app-page")).toMatch(/padding-bottom:\s*var\(--lr-space-4\);/);
    expect(rule("html:has(.decision-bar)")).toMatch(
      /scroll-padding-block-end:\s*var\(--lr-space-2\);/,
    );
  });

  it("comes after the rules it overrides", () => {
    const at = css.lastIndexOf("@media (max-height: 480px)");
    for (const earlier of [".decision-bar {", "html:has(.decision-bar) {", ".lr-app-page {"])
      expect(css.lastIndexOf(earlier, at)).toBeGreaterThan(-1);
    expect(css.indexOf("html:has(.decision-bar) {")).toBeLessThan(at);
  });
});
