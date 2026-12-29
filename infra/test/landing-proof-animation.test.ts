// The proof demo, in the hero since home v2 (ops #4, 23/12 20:13, branch B; rule 9 8086496547):
// one check, its verdict chosen by the Verified | Mismatch switch. The agent's "Done" is found at
// the source (VERIFIED, signed receipt), or it is not (MISMATCH, and where). It is labelled an
// illustration, stands still and complete with reduced motion, pauses on hover, focus or a tap,
// and moves only opacity and transform.
// Two-tenant data: N/A (static text).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const pub = resolve(import.meta.dirname, "../landing/public");
const html = readFileSync(resolve(pub, "index.html"), "utf8");
const css = readFileSync(resolve(pub, "styles.css"), "utf8");
const text = (s: string) =>
  s
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const hero = /<section class="hero">[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
const demo = /<figure class="proof-demo[\s\S]*?<\/figure>/.exec(hero)?.[0] ?? "";

describe("home page: proof demo", () => {
  it("sits in the hero and can take focus", () => {
    expect(demo).not.toBe("");
    expect(demo).toMatch(/<figure class="proof-demo[^"]*" tabindex="0"/);
  });

  it("holds both verdicts and says it is an illustration", () => {
    expect(demo).toContain('<span class="badge b-ok v-ok">VERIFIED</span');
    expect(demo).toContain('<span class="badge b-mis v-mis">MISMATCH</span');
    expect(text(demo)).toContain("Done: Notion page updated.");
    expect(text(demo)).toContain("What differed: the properties.");
    expect(text(hero)).toContain("Illustration · sample data");
    expect(text(demo)).not.toMatch(/certified|compliant|partner|official/i);
    expect(demo).not.toMatch(/<img|<video|<script|style=/);
  });

  it("moves only with motion allowed, pauses on hover, focus or tap, and animates opacity and transform only", () => {
    const motion = css
      .split("@media (prefers-reduced-motion: no-preference) {")
      .find((b) => b.includes("animation: pd-h1 "));
    expect(motion).toBeDefined();
    expect(motion).toMatch(
      /\.lp-fig:is\(:hover, :focus, :focus-within, :active\) \.lp-a \{\s*animation-play-state: paused;/,
    );
    // Outside that block nothing animates, so reduced motion shows both runs, complete.
    const outside = css.replace(
      /@media \(prefers-reduced-motion: no-preference\) \{[\s\S]*?\n\}/g,
      "",
    );
    expect(outside).not.toMatch(/\.pd-[a-z0-9]+ \{[^}]*animation:/);
    for (const name of ["pd-h1", "pd-h2", "pd-h3", "pd-h4", "pd-scan"]) {
      const start = css.indexOf(`@keyframes ${name} {`);
      expect(start, name).toBeGreaterThanOrEqual(0);
      const block = css.slice(start, css.indexOf("\n}", start));
      for (const prop of block.matchAll(/^\s+([a-z-]+):/gm))
        expect(["opacity", "transform"], name).toContain(prop[1]);
    }
  });

  it("never shows both verdicts at once: the Verified | Mismatch switch hides the other one (C12 S1)", () => {
    // Not checked: .v-mis is hidden, and only #hv-mis:checked shows it.
    expect(css).toMatch(/\n\.proof-demo \.v-mis \{\s*display: none;\s*\}/);
    const shows = [...css.matchAll(/\n([^{}\n][^{}]*\.v-mis[^{}]*)\{([^}]*)\}/g)].filter(
      (m) => /display:/.test(m[2] ?? "") && !/display: none;/.test(m[2] ?? ""),
    );
    expect(shows.length).toBeGreaterThan(0);
    for (const m of shows) expect(m[1]?.trim()).toMatch(/^#hv-mis:checked ~ \.proof-demo /);
    // Checked: .v-ok is hidden.
    expect(css).toMatch(/\n#hv-mis:checked ~ \.proof-demo \.v-ok \{\s*display: none;\s*\}/);
  });

  it("the first step fades in at the start of the loop, not at the end, so it never flashes complete (C12 S2)", () => {
    const start = css.indexOf("@keyframes pd-h1 {");
    expect(start).toBeGreaterThanOrEqual(0);
    const block = css.slice(start, css.indexOf("\n}", start));
    expect(block).toMatch(/^@keyframes pd-h1 \{\s*0% \{\s*opacity: 0;/);
  });
});
