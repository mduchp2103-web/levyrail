// The dashboard's opening logo is never drawn over a page for outside readers: the ADR-022 pages
// (/numbers, /reserve) are signed-out pages like the public receipt (public/splash.js, Root.tsx).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SCRIPT = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "..", "public", "splash.js"),
  "utf8",
);

/** Runs public/splash.js on a first open of a session; true when the splash was turned off. */
function firstOpen(path: string) {
  const classes = new Set<string>();
  const stored = new Map<string, string>();
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const splash = new Function("document", "sessionStorage", "location", SCRIPT) as (
    d: unknown,
    s: unknown,
    l: unknown,
  ) => void;
  splash(
    { documentElement: { classList: { add: (c: string) => classes.add(c) } } },
    {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => stored.set(k, v),
    },
    { pathname: path },
  );
  return classes.has("no-splash");
}

describe("no opening logo on the ADR-022 public pages", () => {
  it.each(["/numbers", "/reserve"])("%s never shows it, even on a first open", (path) => {
    expect(firstOpen(path)).toBe(true);
  });
  it.each(["/numbers/x", "/reserved", "/"])("%s is not one of them", (path) => {
    expect(firstOpen(path)).toBe(false);
  });
});
