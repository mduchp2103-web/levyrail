import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DARK, followSystemTheme } from "../src/theme.js";

/** Light and dark follow the system (web-v3): the dark tokens apply to every page. */
afterEach(() => {
  vi.unstubAllGlobals();
  document.documentElement.classList.remove("lr-dark");
});

function system(dark: boolean) {
  const listeners = new Set<() => void>();
  const m = {
    matches: dark,
    media: DARK,
    addEventListener: (_: string, f: () => void) => listeners.add(f),
    removeEventListener: (_: string, f: () => void) => listeners.delete(f),
  };
  vi.stubGlobal("matchMedia", (q: string) => (q === DARK ? m : { ...m, matches: false }));
  return {
    set(next: boolean) {
      m.matches = next;
      listeners.forEach((f) => {
        f();
      });
    },
    listeners,
  };
}

describe("the theme", () => {
  it("is dark while the system asks for dark, and follows a change", () => {
    const s = system(true);
    const stop = followSystemTheme();
    expect(document.documentElement.classList.contains("lr-dark")).toBe(true);
    s.set(false);
    expect(document.documentElement.classList.contains("lr-dark")).toBe(false);
    stop();
    expect(s.listeners.size).toBe(0);
  });

  it("maps the legacy palette onto the tokens, so no page keeps light colours in dark", () => {
    const css = readFileSync(join(import.meta.dirname, "..", "src", "v3-dark.css"), "utf8");
    for (const [legacy, token] of [
      ["bg", "bg"],
      ["ink", "text"],
      ["card", "surface"],
      ["line", "border"],
      ["danger", "danger"],
    ])
      expect(css).toContain(`--${legacy}: var(--lr-color-${token});`);
    const main = readFileSync(join(import.meta.dirname, "..", "src", "main.tsx"), "utf8");
    expect(main).toMatch(/followSystemTheme\(\);/);
  });
});
