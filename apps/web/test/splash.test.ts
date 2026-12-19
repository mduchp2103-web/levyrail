// The logo while the dashboard opens (#278 7627994504): drawn by index.html and styles.css before
// any script of the app runs, on the first open of a session only (public/splash.js), never on a
// public receipt; it takes no click and is hidden from screen readers; with reduced motion the
// logo stands still; an installed iPhone starts on the same colour (startup images).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
const file = (path: string) => readFileSync(join(WEB, path), "utf8");
const html = file("index.html");
const css = file("src/styles.css").replace(/\/\*[\s\S]*?\*\//g, "");

/** Runs public/splash.js against a fake page; returns whether the splash was turned off. */
function run(path: string, stored: Map<string, string> | "broken") {
  const classes = new Set<string>();
  const storage =
    stored === "broken"
      ? {
          getItem: () => {
            throw new Error("SecurityError");
          },
          setItem: () => {
            throw new Error("SecurityError");
          },
        }
      : {
          getItem: (k: string) => stored.get(k) ?? null,
          setItem: (k: string, v: string) => stored.set(k, v),
        };
  const document = { documentElement: { classList: { add: (c: string) => classes.add(c) } } };
  // The file under test, run as the browser runs it, with the page's globals passed in.
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const splash = new Function(
    "document",
    "sessionStorage",
    "location",
    file("public/splash.js"),
  ) as (d: unknown, s: unknown, l: unknown) => void;
  splash(document, storage, { pathname: path });
  return classes.has("no-splash");
}

describe("the logo while the dashboard opens", () => {
  it("plays on the first open of a session and not again", () => {
    const session = new Map<string, string>();
    expect(run("/", session)).toBe(false);
    expect(run("/", session)).toBe(true);
    expect(run("/keys", session)).toBe(true);
    expect(run("/", new Map())).toBe(false); // a new session (another tab after closing)
  });

  it("never on a public receipt, nor without storage", () => {
    expect(run("/r/abc", new Map())).toBe(true);
    expect(run("/r", new Map())).toBe(true); // Root treats exactly /r as the public page too
    expect(run("/rx", new Map())).toBe(false);
    expect(run("/", "broken")).toBe(true);
  });

  it("is in the page before the app, loads its script from the site itself, and is a picture", () => {
    expect(html).toMatch(/<head>[\s\S]*<script src="\/splash.js"><\/script>[\s\S]*<\/head>/);
    expect(html).not.toMatch(/<script>|<style|style="/); // CSP: no inline script or style
    expect(html).toMatch(/<div id="splash" aria-hidden="true">[\s\S]*<svg/);
    expect(html.indexOf('id="splash"')).toBeLessThan(html.indexOf('id="root"'));
    expect(html.match(/class="sleepers"[\s\S]*?<\/g>/)?.[0].match(/<path/g)).toHaveLength(7);
  });

  it("swallows taps while it covers the page, fades out by 4 s at the latest, and is gone when turned off", () => {
    const splash = /\n#splash \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(splash).toMatch(/position: fixed;/);
    // A tap on the logo must not land on a page the person cannot see yet (e.g. Approve on /actions/<id>).
    expect(splash).not.toMatch(/pointer-events/);
    expect(splash).toMatch(/animation: splash-out 0\.15s linear 3\.85s forwards;/);
    expect(css).toMatch(/html\.no-splash #splash \{\s*display: none;\s*\}/);
    expect(css).toMatch(/@keyframes splash-out \{\s*to \{\s*opacity: 0;\s*visibility: hidden;/);
  });

  it("with reduced motion: no drawing or running rails, the logo stands still", () => {
    const reduced =
      /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    expect(reduced).toMatch(
      /#splash \.rails path,\s*#splash \.sleepers path \{\s*animation: none;/,
    );
    expect(reduced).toMatch(/#splash \{\s*animation: splash-out 0s linear 4s forwards;/);
  });

  it("an installed iPhone starts on the same colour: a startup image per size, each its size", () => {
    const links = [
      ...html.matchAll(
        /rel="apple-touch-startup-image"\s+href="\/splash-(\d+)x(\d+)\.png"\s+media="\(device-width: (\d+)px\) and \(device-height: (\d+)px\) and \(-webkit-device-pixel-ratio: (\d)\)/g,
      ),
    ];
    expect(links.length).toBeGreaterThanOrEqual(5);
    for (const [, w, h, dw, dh, ratio] of links) {
      expect(Number(w)).toBe(Number(dw) * Number(ratio));
      expect(Number(h)).toBe(Number(dh) * Number(ratio));
      const png = readFileSync(join(WEB, "public", `splash-${w}x${h}.png`));
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([Number(w), Number(h)]);
      expect(png[25]).toBe(2); // RGB, no transparency
    }
  });
});
