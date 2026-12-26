// The landing's demos play once (C12's motion rule, ops #4 7821321957 point 3), except the loops
// the maintainer asked for (ops #4, 23/12 20:13 Warsaw): the integrations strip and the proof demo,
// and on the home page v2 a loop in each section's picture (founder, 8086146457 point 3; rule 9
// 8086496547 and 8087185399): the hero's pd-* steps and the lp-* micro-loops of Connect, Control,
// Verify and Proof. A picture may loop while it is in view, with a pause, and shows its last frame
// under reduced motion (ops #5 8087060104). Those loop only when motion is allowed and only while
// in view (menu.js adds .in-view, so with JavaScript off nothing loops unseen), pause on hover,
// focus and tap, and each picture has its own pause checkbox. Every card, chip and badge ends lit, so nothing stays dimmed below
// contrast.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(__dirname, "..", "landing", "public", "styles.css"), "utf8");

function keyframes(name: string): string {
  const start = css.indexOf(`@keyframes ${name} {`);
  expect(start, name).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let i = css.indexOf("{", start); i < css.length; i++) {
    if (css[i] === "{") depth++;
    if (css[i] === "}" && --depth === 0) return css.slice(start, i + 1);
  }
  throw new Error(`unclosed @keyframes ${name}`);
}

describe("landing motion", () => {
  it("loops only in the strip, the proof demo and the home pictures, only with motion allowed, and pauses on hover, focus, tap and its checkbox", () => {
    const html = readFileSync(join(__dirname, "..", "landing", "public", "index.html"), "utf8");
    // Top-level blocks: [prelude, body].
    const blocks: [string, string][] = [];
    for (let i = 0, start = 0, depth = 0, open = 0; i < css.length; i++) {
      if (css[i] === "{" && depth++ === 0) open = i;
      if (css[i] === "}" && --depth === 0) {
        blocks.push([css.slice(start, open).trim(), css.slice(open + 1, i)]);
        start = i + 1;
      }
    }
    const looping = blocks.filter(([, body]) => /\binfinite\b/.test(body));
    // (a) every infinite sits inside @media (prefers-reduced-motion: no-preference)
    for (const [prelude] of looping)
      expect(prelude).toMatch(
        /^(\/\*[\s\S]*?\*\/\s*)*@media \(prefers-reduced-motion: no-preference\)$/,
      );
    const rules = looping.flatMap(([, body]) =>
      [...body.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m): [string, string] => [
        m[1]?.trim() ?? "",
        m[2] ?? "",
      ]),
    );
    const loops = rules.filter(([, decl]) => /\binfinite\b/.test(decl));
    expect(loops.length).toBeGreaterThan(0);
    const pauses = blocks
      .flatMap(([, body]) => [...body.matchAll(/([^{}]+)\{([^{}]*)\}/g)])
      .filter((m) => /animation-play-state:\s*paused/.test(m[2] ?? ""))
      .map((m) => m[1]?.trim() ?? "")
      .filter((sel) =>
        [":hover", ":focus", ":focus-within", ":active"].every((p) => sel.includes(p)),
      );
    for (const [selector, decl] of loops) {
      // (c) only the strip-drift, pd-* and lp-* animations loop
      expect(/animation:\s*([\w-]+)/.exec(decl)?.[1], selector).toMatch(
        /^(strip-drift|pd-[\w-]+|lp-[\w-]+)$/,
      );
      // (b) a paused rule under :hover, :focus, :focus-within and :active reaches the looping elements
      const cls = /\.([\w-]+)\s*$/.exec(selector)?.[1] ?? "";
      const holders = [...html.matchAll(/class="([^"]*)"/g)]
        .map((m) => (m[1] ?? "").split(/\s+/))
        .filter((c) => c.includes(cls));
      expect(holders.length, selector).toBeGreaterThan(0);
      const reached = pauses.some((sel) => {
        const last = /(?:\s|^)((?::is\([^)]*\)|\.[\w-]+)+)\s*$/.exec(sel)?.[1] ?? "";
        const targets = [...last.matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
        return holders.every((h) => targets.some((t) => t !== undefined && h.includes(t)));
      });
      expect(reached, selector).toBe(true);
      // (e) a picture's loop runs only while menu.js marks it in view: still by default
      if (!/^strip-drift$/.test(/animation:\s*([\w-]+)/.exec(decl)?.[1] ?? ""))
        expect(selector).toMatch(/^html\.js \.lp-fig\.in-view /);
    }
    // (d) every .lp-fig holds its pause checkbox: the checkbox comes right before the picture, a
    // label names it, and checking it pauses the picture.
    const figs = [...html.matchAll(/(<[^<>]*>)\s*<[a-z]+\b[^>]*\bclass="[^"]*\blp-fig\b[^"]*"/g)];
    expect(figs.length).toBeGreaterThan(0);
    expect(figs).toHaveLength(html.match(/\blp-fig\b/g)?.length ?? 0);
    for (const [fig, input] of figs) {
      const id = /^<input class="pause-in" type="checkbox" id="([\w-]+)" \/>$/.exec(
        input ?? "",
      )?.[1];
      expect(id, fig).toBeDefined();
      expect(html, fig).toContain(`<label class="pause-l" for="${id}">`);
    }
    expect(css).toMatch(/\.pause-in:checked ~ \.lp-fig \* \{\s*animation-play-state: paused;/);
  });

  it("ends every reveal lit, at full opacity", () => {
    for (const name of ["lit1", "lit2", "lit3", "lit4", "stamp", "show1", "show2", "show3"]) {
      const block = keyframes(name);
      const last = block.slice(block.lastIndexOf("%"));
      expect(block, name).toMatch(/100% \{/);
      expect(last, name).toMatch(/opacity: 1;/);
    }
  });

  it("dims a card no further than 0.9, so its labels keep at least 4.5:1 contrast while dim", () => {
    for (const name of ["lit1", "lit2", "lit3", "lit4"]) {
      for (const m of keyframes(name).matchAll(/opacity: ([\d.]+);/g)) {
        expect(Number(m[1]), name).toBeGreaterThanOrEqual(0.9);
      }
    }
  });

  it("sets animations only through the shorthand, so the checks below see every one", () => {
    expect(css).not.toMatch(/animation-(name|iteration-count|fill-mode):/);
  });

  it("keeps each demo animation to one pass that holds its end state", () => {
    const uses = css.match(/animation: \w+ [^;]+;/g) ?? [];
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses.filter((x) => /\b(lit\d|stamp|show\d|dots|press)\b/.test(x))) {
      expect(u).toMatch(/ 1 both;$/);
    }
  });
});
