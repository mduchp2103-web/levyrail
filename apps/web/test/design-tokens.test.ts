import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
const css = readFileSync(join(WEB, "src/design/tokens.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);
const main = readFileSync(join(WEB, "src/main.tsx"), "utf8");

/** The custom properties declared in the first block whose selector is exactly `selector`. */
function block(selector: string, source = css): Map<string, string> {
  const at = source.search(
    new RegExp(`(^|\\n)\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{`),
  );
  if (at < 0) throw new Error(`no block ${selector}`);
  const open = source.indexOf("{", at);
  const body = source.slice(open + 1, source.indexOf("}", open));
  const vars = new Map<string, string>();
  for (const m of body.matchAll(/(--lr-[\w-]+)\s*:\s*([^;]+);/g))
    vars.set(m[1] ?? "", (m[2] ?? "").trim());
  return vars;
}

const light = block(":root");
const dark = new Map([...light, ...block(".lr-dark")]);

function resolve(theme: Map<string, string>, name: string, depth = 0): string {
  const value = theme.get(name);
  if (value === undefined) throw new Error(`undefined token ${name}`);
  const ref = /^var\((--lr-[\w-]+)\)$/.exec(value);
  if (ref === null) return value;
  if (depth > 8) throw new Error(`cycle at ${name}`);
  return resolve(theme, ref[1] ?? "", depth + 1);
}

function luminance(hex: string): number {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (m === null) throw new Error(`not a #rrggbb colour: ${hex}`);
  const n = Number.parseInt(m[1] ?? "", 16);
  const lin = (c: number): number => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
}

function contrast(theme: Map<string, string>, fg: string, bg: string): number {
  const [a, b] = [luminance(resolve(theme, fg)), luminance(resolve(theme, bg))];
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const grounds = [
  "--lr-color-bg",
  "--lr-color-surface",
  "--lr-color-surface-sunken",
  "--lr-color-surface-hover",
];
const texts = ["--lr-color-text", "--lr-color-text-muted", "--lr-color-text-subtle"];
const statuses = ["success", "warning", "info", "danger", "neutral"];

describe.each([
  ["light", light],
  ["dark", dark],
])("design tokens, %s theme", (_name, theme) => {
  it("every text colour is 4.5:1 or more on every ground", () => {
    for (const fg of [...texts, "--lr-color-accent"])
      for (const bg of grounds)
        expect(contrast(theme, fg, bg), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
  });

  it("text on the accent, and inverse text on the text colour, is 4.5:1 or more", () => {
    expect(contrast(theme, "--lr-color-on-accent", "--lr-color-accent")).toBeGreaterThanOrEqual(
      4.5,
    );
    expect(
      contrast(theme, "--lr-color-on-accent", "--lr-color-accent-hover"),
    ).toBeGreaterThanOrEqual(4.5);
    expect(contrast(theme, "--lr-color-text-inverse", "--lr-color-text")).toBeGreaterThanOrEqual(
      4.5,
    );
  });

  it("each status word is 4.5:1 or more on its own soft ground and on the surface", () => {
    for (const s of statuses) {
      expect(contrast(theme, `--lr-color-${s}`, `--lr-color-${s}-soft`), s).toBeGreaterThanOrEqual(
        4.5,
      );
      expect(contrast(theme, `--lr-color-${s}`, "--lr-color-surface"), s).toBeGreaterThanOrEqual(
        4.5,
      );
    }
  });

  it("a control's edge and the focus ring are 3:1 or more on the grounds (WCAG 1.4.11)", () => {
    for (const bg of grounds) {
      expect(contrast(theme, "--lr-color-border-strong", bg), bg).toBeGreaterThanOrEqual(3);
      expect(contrast(theme, "--lr-color-focus", bg), bg).toBeGreaterThanOrEqual(3);
    }
  });
});

describe("design tokens, structure", () => {
  it("a token that embeds a colour token (a ring, a shadow) is declared again in the dark theme", () => {
    // var() inside a custom property resolves where it is declared (:root), so .lr-dark would
    // inherit the light value unless it declares the token itself.
    const dark = block(".lr-dark");
    for (const [name, value] of light)
      if (/var\(--lr-color-/.test(value) && !/^var\([^)]*\)$/.test(value))
        expect(dark.has(name), name).toBe(true);
  });

  it("every var() inside a value names a declared token", () => {
    for (const theme of [light, dark])
      for (const [name, value] of theme)
        for (const m of value.matchAll(/var\((--lr-[\w-]+)\)/g))
          expect(theme.has(m[1] ?? ""), `${name} -> ${m[1] ?? ""}`).toBe(true);
  });

  it("each theme block is declared once", () => {
    expect(css.match(/(^|\n)\s*\.lr-dark\s*\{/g)?.length).toBe(1);
    expect(css.slice(0, css.indexOf("@media")).match(/(^|\n)\s*:root\s*\{/g)?.length).toBe(1);
  });

  it("the dark theme only overrides tokens the light theme declares", () => {
    for (const name of block(".lr-dark").keys()) expect(light.has(name), name).toBe(true);
  });

  it("every var() reference resolves", () => {
    for (const theme of [light, dark])
      for (const name of theme.keys()) expect(() => resolve(theme, name)).not.toThrow();
  });

  it("with reduced motion every duration token is 0ms", () => {
    const at = css.indexOf("@media (prefers-reduced-motion: reduce)");
    expect(at).toBeGreaterThan(-1);
    const reduced = block(
      ":root",
      css.slice(at + "@media (prefers-reduced-motion: reduce)".length),
    );
    const durations = [...light.keys()].filter((k) => k.startsWith("--lr-duration-"));
    expect(durations.length).toBeGreaterThan(0);
    for (const d of durations) expect(reduced.get(d), d).toBe("0ms");
  });

  it("is loaded before styles.css, so a screen's own rule can still win", () => {
    const tokens = main.indexOf('import "./design/tokens.css"');
    expect(tokens).toBeGreaterThan(-1);
    expect(tokens).toBeLessThan(main.indexOf('import "./styles.css"'));
  });
});
