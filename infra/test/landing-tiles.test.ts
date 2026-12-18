// Section 4 tiles (C12; C6's outline docs/marketing/landing-sections.md): a tile is one heading,
// one line and an art box of fixed height, so tiles come and go per gate with no layout shift.
// Motion: once on scroll into view (CSS scroll-driven, no script) and again on hover or keyboard
// focus; opacity and transform only; nothing under reduced motion. Two-tenant data: N/A.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(import.meta.dirname, "../landing/public/styles.css"), "utf8");

function block(start: number): string {
  let depth = 0;
  for (let i = css.indexOf("{", start); i < css.length; i++) {
    if (css[i] === "{") depth++;
    if (css[i] === "}" && --depth === 0) return css.slice(start, i);
  }
  return "";
}

describe("landing tiles", () => {
  it("lay out as a grid of cards; the art box has a fixed height (no shift as steps appear)", () => {
    expect(css).toMatch(/\.tiles \{[^}]*grid-template-columns:\s*repeat\(auto-fit, minmax\(/);
    expect(css).toMatch(/\.tile-art \{[^}]*height:\s*\d+px;[^}]*overflow:\s*hidden/);
    expect(css).toMatch(/\.tile p \{[^}]*max-width:\s*60ch/);
  });

  it("move only under no-preference, by opacity and transform, and never loop", () => {
    // Every no-preference block on the page, joined (the page has more than one).
    const motion = [...css.matchAll(/@media \(prefers-reduced-motion: no-preference\)/g)]
      .map((m) => block(m.index))
      .join("\n");
    const uses = [...css.matchAll(/animation:\s*(tile-[a-z-]+)[^;]*;/g)];
    expect(uses.map((m) => m[1]).sort()).toEqual(["tile-step", "tile-step-again"]);
    for (const m of uses) {
      expect(motion, m[0]).toContain(m[0]);
      expect(m[0]).not.toMatch(/infinite|alternate/);
    }
    for (const name of ["tile-step", "tile-step-again"]) {
      const frames = new RegExp(`@keyframes ${name} \\{([\\s\\S]*?)\\n\\}`).exec(css)?.[1] ?? "";
      expect(frames, name).not.toBe("");
      const props = [...frames.matchAll(/([a-z-]+):/g)].map((m) => m[1]);
      expect(
        props.every((p) => p === "opacity" || p === "transform"),
        name,
      ).toBe(true);
    }
  });

  it("scroll-in uses the tile's own named view timeline, behind @supports (no script)", () => {
    const at = css.indexOf("@supports (animation-timeline: view())");
    const sup = block(at).slice(block(at).indexOf("{")); // the body, not the condition
    expect(sup).toMatch(/\.tile \{\s*view-timeline:\s*--tile block;/);
    expect(sup).toMatch(/animation-timeline:\s*--tile;/);
    // view() on a step would pick the art box (overflow: hidden) as its scroller and never move.
    expect(sup).not.toMatch(/animation-timeline:\s*view\(\)/);
  });

  it("replays on hover and on keyboard focus, not on hover alone", () => {
    expect(css).toMatch(/\.tile:is\(:hover, :focus-within\) \.tile-step \{[^}]*tile-step-again/);
  });
});
