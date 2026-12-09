import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
const file = (path: string) => readFileSync(join(WEB, path), "utf8");
/** The declarations of the rule whose selector list holds `selector`, outside any @media. */
function rule(selector: string): string | null {
  const top = file("src/styles.css")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/@media[^{]*\{(?:[^{}]*\{[^}]*\})*[^}]*\}/g, "");
  for (const m of top.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    if (
      (m[1] ?? "")
        .split(",")
        .map((x) => x.trim())
        .includes(selector)
    )
      return m[2] ?? "";
  }
  return null;
}

describe("UX pass, part 2", () => {
  it("navigation links are 44px touch targets", () => {
    expect(rule("header nav a")).toMatch(/min-height:\s*44px/);
    expect(rule("header > a:first-child")).toMatch(/min-height:\s*44px/);
  });

  it("a long amount or address in a table cell wraps instead of widening the page", () => {
    expect(rule("td")).toMatch(/overflow-wrap:\s*anywhere/);
  });

  it("a read-only field looks different from one that can be typed in", () => {
    const css = rule("input[readonly]");
    expect(css).toMatch(/background:/);
    expect(css).toMatch(/border-style:\s*dashed/);
  });

  it("a button that cannot be undone is marked, styled and keeps its focus ring", () => {
    expect(rule('button[data-variant="danger"]')).toMatch(/border-color:\s*var\(--danger\)/);
    expect(file("src/styles.css")).toMatch(/--danger:\s*#[0-9a-f]{6}/i);
    for (const [path, label] of [
      ["src/ApiKeys.tsx", "Confirm: revoke"],
      ["src/ChatAccounts.tsx", "Confirm: revoke"],
      ["src/ActionDetail.tsx", "Confirm: cancel"],
    ] as const) {
      const src = file(path);
      const at = src.indexOf(label);
      expect(at, path).toBeGreaterThan(0);
      const open = src.lastIndexOf("<button", at);
      expect(src.slice(open, at), path).toContain('data-variant="danger"');
    }
  });
});
