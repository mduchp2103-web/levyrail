// The home page's opening logo (ops #4 8006021530): the dashboard's drawing, made by /splash.js on
// the home page only, once per browser session, never on back or forward, never with a #section,
// never with reduced motion or on a slow start; 0.8 s at most, ended at once by a tap, a key, a
// wheel or a scroll. No inline script or style; without JavaScript the page is as before.
// Two-tenant data: N/A (static page).
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = resolve(import.meta.dirname, "../landing/public");
const read = (f: string) => readFileSync(resolve(dir, f), "utf8");
const pages = readdirSync(dir).filter((f) => f.endsWith(".html"));
const js = existsSync(resolve(dir, "splash.js")) ? read("splash.js") : "";
const app = readFileSync(resolve(import.meta.dirname, "../../apps/web/index.html"), "utf8");

describe("home page splash", () => {
  it("only the home page loads /splash.js, deferred, from its own origin", () => {
    for (const p of pages) {
      const tags = read(p).match(/<script[^>]*splash\.js[^>]*>/g) ?? [];
      expect(tags, p).toEqual(p === "index.html" ? ['<script src="/splash.js" defer>'] : []);
    }
  });

  it("checks the page, the session, the hash, back/forward, reduced motion and a slow start", () => {
    expect(js).toMatch(/location\.pathname !== "\/" && location\.pathname !== "\/index\.html"/);
    expect(js).toMatch(/sessionStorage\.getItem\(KEY\) === "1"/);
    expect(js).toMatch(/location\.hash !== ""/);
    expect(js).toMatch(/nav\.type === "back_forward"/);
    expect(js).toMatch(/matchMedia\("\(prefers-reduced-motion: reduce\)"\)\.matches/);
    expect(js).toMatch(/first-contentful-paint/);
    // Safari private mode throws on sessionStorage: no storage means no splash, never a crash
    expect(js).toMatch(
      /try \{\s*if \(sessionStorage\.getItem\(KEY\) === "1"\) return true;\s*sessionStorage\.setItem\(KEY, "1"\);\s*\} catch \{\s*return true;/,
    );
  });

  it("lets the first tap reach the page: the layer takes no pointer events, the window listens", () => {
    const css = readFileSync(resolve(import.meta.dirname, "../landing/public/styles.css"), "utf8");
    expect(css).toMatch(/\.splash \{[^}]*pointer-events: none;/);
    expect(js).toMatch(/window\.addEventListener\(e, end, \{ capture: true, passive: true \}\)/);
  });

  it("lasts 0.8 s at most and ends at once on a tap, a key, a wheel or a scroll", () => {
    const max = Number(/var MAX_MS = (\d+);/.exec(js)?.[1] ?? "Infinity");
    expect(max).toBeLessThanOrEqual(800);
    expect(js).toMatch(/window\.setTimeout\(end, MAX_MS\)/);
    for (const e of ["pointerdown", "keydown", "wheel", "touchstart", "scroll"])
      expect(js, e).toContain(`"${e}"`);
  });

  it("draws the dashboard's logo: the same rails and sleepers", () => {
    const paths = (s: string) => [...s.matchAll(/"(M[\d. A-Z]+)"/g)].map((m) => m[1]);
    const splash = /<div id="splash"[\s\S]*?<\/div>/.exec(app)?.[0] ?? "";
    expect(paths(js)).toEqual(paths(splash));
    expect(paths(js)).toHaveLength(9);
  });

  it("adds no inline script or style to any page, and the layer is hidden from assistive tech", () => {
    for (const p of pages) {
      expect(read(p), p).not.toMatch(/\sstyle=/);
      expect(read(p), p).not.toMatch(/<script(?![^>]*(application\/ld\+json|\ssrc=))/);
    }
    expect(js).toMatch(/setAttribute\("aria-hidden", "true"\)/);
    expect(js).not.toMatch(/\.style\.|innerHTML|eval\(/);
  });
});
