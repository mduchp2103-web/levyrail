// The proof demo in #connect (ops #4, 23/12 20:13, branch B): two runs of one check in 12
// seconds. The agent's "Done" is found at the source (VERIFIED, receipt signed), then it is not
// (MISMATCH, and where). It is labelled an illustration, stands still and complete with reduced
// motion, pauses on hover, focus or a tap, and moves only opacity and transform.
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
const connect = /<section id="connect"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
const demo = /<figure class="proof-demo"[\s\S]*?<\/figure>/.exec(connect)?.[0] ?? "";

describe("home page: proof demo", () => {
  it("sits in #connect, after the heading and before the cards, and can take focus", () => {
    expect(demo).not.toBe("");
    expect(connect.indexOf('<figure class="proof-demo"')).toBeGreaterThan(
      connect.indexOf('id="connect-h"'),
    );
    expect(connect.indexOf('<figure class="proof-demo"')).toBeLessThan(
      connect.indexOf('class="connect-grid"'),
    );
    expect(demo).toMatch(/<figure class="proof-demo" tabindex="0"/);
  });

  it("shows both runs and says it is an illustration", () => {
    const [one, two] = [...demo.matchAll(/<ol class="pd-round[\s\S]*?<\/ol>/g)].map((m) =>
      text(m[0]),
    );
    expect(one).toContain("Done: Notion page updated.");
    expect(one).toContain("Reads the page back in Notion.");
    expect(one).toContain("VERIFIED");
    expect(one).toContain("Receipt signed.");
    expect(two).toContain("Done: Notion page updated.");
    expect(two).toContain("no change found.");
    expect(two).toContain("MISMATCH");
    expect(two).toContain("Expected: Status = Published · Found: Status = Draft");
    expect(text(demo)).toContain("Illustration with sample data, not a real receipt.");
    expect(text(demo)).not.toMatch(/certified|compliant|partner|official/i);
    expect(demo).not.toMatch(/<img|<video|<script|style=/);
  });

  it("moves only with motion allowed, pauses on hover, focus or tap, and animates opacity and transform only", () => {
    const motion = css
      .split("@media (prefers-reduced-motion: no-preference) {")
      .find((b) => b.includes(".pd-r1"));
    expect(motion).toBeDefined();
    expect(motion).toMatch(
      /\.proof-demo:is\(:hover, :focus, :focus-within, :active\) :is\(\.pd-round, \.pd-step\) \{\s*animation-play-state: paused;/,
    );
    // Outside that block nothing animates, so reduced motion shows both runs, complete.
    const outside = css.replace(
      /@media \(prefers-reduced-motion: no-preference\) \{[\s\S]*?\n\}/g,
      "",
    );
    expect(outside).not.toMatch(/\.pd-[a-z0-9]+ \{[^}]*animation:/);
    for (const name of ["pd-r1", "pd-r2", "pd-s2", "pd-s3", "pd-s4"]) {
      const start = css.indexOf(`@keyframes ${name} {`);
      expect(start, name).toBeGreaterThanOrEqual(0);
      const block = css.slice(start, css.indexOf("\n}", start));
      for (const prop of block.matchAll(/^\s+([a-z-]+):/gm))
        expect(["opacity", "transform"], name).toContain(prop[1]);
    }
  });

  it("never shows both runs at once: one fades out fully before the other starts (C12 S1)", () => {
    // Each round's keyframes as [percent, opacity] pairs, in order.
    const stops = (name: string) => {
      const start = css.indexOf(`@keyframes ${name} {`);
      const block = css.slice(start, css.indexOf("\n}", start));
      const out: [number, number][] = [];
      for (const m of block.matchAll(/((?:\d+%,?\s*)+)\{\s*opacity: ([01]);/g))
        for (const p of (m[1] ?? "").match(/\d+/g) ?? []) out.push([Number(p), Number(m[2])]);
      return out.sort((a, b) => a[0] - b[0]);
    };
    // Where a round is not fully hidden: from the last stop at 0 before a run of 1s to the first
    // stop at 0 after it.
    const visible = (s: [number, number][]) => {
      const spans: [number, number][] = [];
      let lastZero = 0;
      let open: number | null = null;
      for (const [at, op] of s) {
        if (op === 1 && open === null) open = lastZero;
        if (op === 0) {
          if (open !== null) spans.push([open, at]);
          open = null;
          lastZero = at;
        }
      }
      if (open !== null) spans.push([open, 100]);
      return spans;
    };
    const r1 = visible(stops("pd-r1"));
    const r2 = visible(stops("pd-r2"));
    expect(r1.length).toBeGreaterThan(0);
    expect(r2.length).toBeGreaterThan(0);
    for (const [a1, b1] of r1)
      for (const [a2, b2] of r2)
        expect(b1 <= a2 || b2 <= a1, `${a1}-${b1} vs ${a2}-${b2}`).toBe(true);
  });

  it("the first run fades in at the start of the loop, not at the end, so it never flashes complete (C12 S2)", () => {
    const start = css.indexOf("@keyframes pd-r1 {");
    const block = css.slice(start, css.indexOf("\n}", start));
    expect(block).toMatch(/0% \{\s*opacity: 0;/);
    expect(block).toMatch(/48%,\s*100% \{\s*opacity: 0;/);
  });
});
