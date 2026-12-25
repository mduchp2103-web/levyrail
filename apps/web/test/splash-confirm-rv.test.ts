// The client opens the e-mailed /confirm link fresh, and a reader opens /rv fresh: on a first open
// of a session the opening logo must not be drawn over either page. The splash's 4 s fallback
// leaves it visible but transparent on top, so the page's button cannot be pressed (C7 B1,
// levyrail-ops #5 8076128160).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CONFIRM_PATH } from "../src/confirm-link";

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

describe("no opening logo on /confirm and /rv", () => {
  it.each([CONFIRM_PATH, "/rv", "/rv/abc"])("%s never shows it, even on a first open", (path) => {
    expect(firstOpen(path)).toBe(true);
  });
  it.each(["/confirmed", "/confirm/x", "/rvx", "/v/abc", "/"])("%s is not one of them", (path) => {
    expect(firstOpen(path)).toBe(false);
  });
});
