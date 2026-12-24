// Third first-user walk (24/12, at 375): in the open drawer the sections scrolled inside their
// own 456px box and stopped at a divider under Budgets, so Wallets, Reports, API keys and
// Approval channels sat below it with nothing to say so. The drawer panel already scrolls; now it
// is the one scroll (C12, 8015737587): the sidebar grows to its content and the nav has no
// scroll of its own, on a phone only. jsdom lays nothing out: the rules are checked here, the
// layout in Chromium at 375×667 (in the PR).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"),
  "utf8",
).replace(/\/\*[^]*?\*\//g, "");
const phone = [...css.matchAll(/@media \(max-width: 959px\) \{([\s\S]*?)\n\}/g)]
  .map((m) => m[1] ?? "")
  .join("\n");
const rule = (selector: string) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...phone.matchAll(new RegExp(`(?:^|\\n|,)\\s*${escaped}\\s*\\{([^}]*)\\}`, "g"))]
    .map((m) => m[1] ?? "")
    .join("\n");
};

describe("the open drawer on a phone", () => {
  it("is the one scroll: the panel scrolls and keeps the page behind still", () => {
    const panel = rule(".lr-app-side:has(nav[data-open])");
    expect(panel).toMatch(/overflow-y:\s*auto/);
    expect(panel).toMatch(/overscroll-behavior:\s*contain/);
  });

  it("lets the sidebar grow to its content", () => {
    expect(rule(".lr-app-side:has(nav[data-open]) .lr-sidebar")).toMatch(/height:\s*auto/);
  });

  it("gives the nav no scroll of its own", () => {
    const nav = rule(".lr-app-side:has(nav[data-open]) .lr-sidebar-nav");
    expect(nav).toMatch(/overflow-y:\s*visible/);
    expect(nav).toMatch(/flex:\s*none/);
  });
});
