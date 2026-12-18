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
    const shell = file("src/ui/shell.css");
    expect(shell).toMatch(/\n\.lr-nav-link\.lr-nav-link \{[^}]*min-height: var\(--lr-tap-target\)/);
    expect(shell).toMatch(/\n\.lr-brand\.lr-brand \{[^}]*min-height: var\(--lr-tap-target\)/);
  });

  it("table cells keep numbers whole: a wide table scrolls instead of breaking amounts", () => {
    expect(rule("td") ?? "").not.toMatch(/overflow-wrap:\s*anywhere/);
    expect(rule("th") ?? "").not.toMatch(/overflow-wrap:\s*anywhere/);
  });

  it("a read-only field looks different, and the rule out-ranks the base field rule", () => {
    const selector = 'input[readonly]:not([type="checkbox"]):not([type="radio"])';
    expect(rule("textarea[readonly]")).toMatch(/border-style:\s*dashed/);
    const css = rule(selector);
    expect(css).toMatch(/background:/);
    expect(css).toMatch(/border-style:\s*dashed/);
    const text = file("src/styles.css");
    // Same or higher specificity than the base rule, and after it, so it wins.
    expect(text.indexOf(selector)).toBeGreaterThan(
      text.indexOf('input:not([type="checkbox"]):not([type="radio"])'),
    );
  });

  it("a button that cannot be undone is marked and styled, hover included, with a distinct focus ring", () => {
    const base = rule('button[data-variant="danger"]') ?? "";
    expect(base).toMatch(/border-color:\s*var\(--danger\)/);
    expect(base).toMatch(/(?:^|[;\s])color:\s*var\(--danger\)/);
    expect(base).toMatch(/background:\s*transparent/);
    // Inside the hover query: a touch screen keeps :hover on the last tapped button.
    const hover =
      /@media \(hover: hover\) \{\s*button\[data-variant="danger"\]:hover:not\(:disabled\) \{([^}]*)\}/.exec(
        file("src/styles.css"),
      )?.[1] ?? "";
    expect(hover).toMatch(/background:\s*var\(--danger\)/);
    expect(hover).toMatch(/color:\s*#fff/);
    expect(rule('button[data-variant="danger"]:focus-visible')).toMatch(
      /outline-color:\s*var\(--ink\)/,
    );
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
