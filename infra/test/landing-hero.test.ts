// The home page hero (C12, spec v1 ops #4 7823375886; C6's go 7829351388; home v2, rule 9
// 8086496547): the proof-demo panel shows the agent's line, the source page, the verdict, then the
// signed receipt, in four steps. CSS only, opacity and transform only, only under
// prefers-reduced-motion: no-preference. Every row holds its room from the first paint (no layout
// shift). The landing reads the app's design tokens from a copy that must
// stay byte-identical. Two-tenant data: N/A (static page).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const dir = resolve(root, "infra/landing/public");
const html = readFileSync(resolve(dir, "index.html"), "utf8");
const css = readFileSync(resolve(dir, "styles.css"), "utf8");
const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const hero = /<section class="hero">[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";

/** The body of the one `@media (prefers-reduced-motion: no-preference)` block. */
function motionBlock(): string {
  const start = css.indexOf("@media (prefers-reduced-motion: no-preference)");
  let depth = 0;
  for (let i = css.indexOf("{", start); i < css.length; i++) {
    if (css[i] === "{") depth++;
    if (css[i] === "}" && --depth === 0) return css.slice(start, i);
  }
  return "";
}

describe("landing design tokens", () => {
  it("tokens.css is a byte-identical copy of the app's tokens", () => {
    const app = readFileSync(resolve(root, "apps/web/src/design/tokens.css"));
    const landing = readFileSync(resolve(dir, "tokens.css"));
    expect(landing.equals(app)).toBe(true);
  });

  it("the home page loads tokens.css before styles.css, both from its own origin", () => {
    const t = html.search(/<link rel="stylesheet" href="\/tokens\.css\?v=[0-9a-f]{10}" \/>/);
    const s = html.search(/<link rel="stylesheet" href="\/styles\.css\?v=[0-9a-f]{10}" \/>/);
    expect(t).toBeGreaterThan(-1);
    expect(s).toBeGreaterThan(t);
  });
});

describe("home page hero receipt", () => {
  it("shows the steps in order, with no signed step before signing runs, as an illustration", () => {
    const at = ["pd-s1", "pd-s2", "pd-s3", "pd-s4"].map((k) => hero.indexOf(`pd-step ${k}`));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    // "Signed" may show only in .pd-s4, the receipt step, after the check in .pd-s3.
    expect(text(hero.slice(at[0], at[3]))).not.toMatch(/\bsigned\b/i);
    expect(at[3]).toBeGreaterThan(at[2] ?? Infinity);
    expect(text(hero)).toContain("Illustration · sample data");
  });

  it("the receipt is the last step, and both verdicts sit in the check step", () => {
    const at = ["pd-s3", "pd-s4"].map((k) => hero.indexOf(`pd-step ${k}`));
    const s3 = hero.slice(at[0], at[1]);
    const s4 = /pd-step pd-s4[\s\S]*?<\/figure>/.exec(hero)?.[0] ?? "";
    expect(s4).toContain('class="receipt"');
    expect(s3).toMatch(/<span class="badge b-ok v-ok">VERIFIED</);
    expect(s3).toMatch(/<span class="badge b-mis v-mis">MISMATCH</);
  });

  it("moves once, by opacity and transform only, and only for people who did not ask for less", () => {
    const block = motionBlock();
    const uses = [...css.matchAll(/animation:\s*(hero-[a-z]+)[^;]*;/g)];
    expect(uses.length).toBeGreaterThanOrEqual(2);
    for (const m of uses) {
      expect(block, m[0]).toContain(m[0]);
      expect(m[0]).not.toMatch(/infinite|alternate/);
    }
    for (const name of ["hero-wait", "hero-verified"]) {
      const frames = new RegExp(`@keyframes ${name} \\{([\\s\\S]*?)\\n\\}`).exec(css)?.[1] ?? "";
      expect(frames, name).not.toBe("");
      const props = [...frames.matchAll(/([a-z-]+):/g)].map((m) => m[1]);
      expect(
        props.every((p) => p === "opacity" || p === "transform"),
        name,
      ).toBe(true);
    }
  });

  it("adds no script and no inline style (CSP: script-src and style-src 'self')", () => {
    expect(hero).not.toMatch(/<script|\sstyle=/);
  });
});
