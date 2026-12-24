// Fourth first-user walk (24/12, finding 7): on a phone the Activity tab row was cut at the edge
// ("Failed" half off screen) and "All" was 35px wide. C12 (8019460012, `ui/tabs.css` and the
// selected tab's scroll): on a phone the row scrolls inside itself with no bar and without moving
// the page, every tab is at least one tap target wide, and the selected tab is scrolled into view
// when the row is wider than its box. Desktop is unchanged. jsdom lays nothing out: the rules are
// read here, the layout in Chromium at 375 (in the PR).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Tabs } from "../src/ui/Tabs.js";

// jsdom has no scrollIntoView: each case sets its own spy, put back afterwards.
const own = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (own === undefined) Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  else Object.defineProperty(HTMLElement.prototype, "scrollIntoView", own);
});

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/ui/tabs.css"),
  "utf8",
).replace(/\/\*[^]*?\*\//g, "");
const phone = /@media \(max-width: 479px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
const rule = (block: string, selector: string) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(block)?.[1] ?? "";
};
const TABS = ["All", "Waiting", "Verified", "Failed", "Needs review"].map((label) => ({
  id: label.toLowerCase(),
  label,
}));

describe("tabs on a phone", () => {
  it("the row scrolls inside itself, with no bar and without moving the page", () => {
    const list = rule(phone, ".lr-tabs-list");
    expect(list).toMatch(/scrollbar-width:\s*none/);
    expect(list).toMatch(/overscroll-behavior-x:\s*contain/);
  });

  it("every tab is at least one tap target wide", () => {
    expect(rule(phone, ".lr-tabs .lr-tab")).toMatch(/min-inline-size:\s*var\(--lr-tap-target\)/);
    // Not squeezed below its label: the row scrolls instead (C12 S1 on #2062).
    expect(rule(phone, ".lr-tabs .lr-tab")).toMatch(/flex:\s*none/);
  });
});

describe.each(["failed", "needs review"])("selected tab %s", (selected) => {
  it("is scrolled into view, nearest edge only, when the row is wider than its box", () => {
    const spy = vi.fn();
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(500);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(343);
    HTMLElement.prototype.scrollIntoView = spy;
    render(
      <Tabs label="Actions" tabs={TABS} selected={selected} onSelect={() => undefined}>
        <p>panel</p>
      </Tabs>,
    );
    const tab = screen.getByRole("tab", { selected: true });
    expect(spy).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
    expect(spy.mock.contexts.at(-1)).toBe(tab);
  });

  it("is left where it is when the whole row fits", () => {
    const spy = vi.fn();
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(343);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(343);
    HTMLElement.prototype.scrollIntoView = spy;
    render(
      <Tabs label="Actions" tabs={TABS} selected={selected} onSelect={() => undefined}>
        <p>panel</p>
      </Tabs>,
    );
    expect(spy).not.toHaveBeenCalled();
  });
});
