import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { createFakeApi } from "../src/fake-api.js";
import { ACTION_A1, ACTION_B1, ORG_A, ORG_B, twoOrgs } from "./fixtures.js";

/**
 * Round 6, R6-12f (C12, ops #2 8134095469): a control tabbed to under the sticky decision bar
 * (the content's blocks, the Receipt link) had its focus ring drawn behind the bar. The page keeps
 * the bar's measured height in `--lr-decision-bar-height` while the bar is shown, and the page's
 * scroll padding stops a focused control above the bar (and the phone's tab bar). jsdom has no
 * layout: the height is stubbed, the CSS rule is read from the file. Two orgs.
 */
const VAR = "--lr-decision-bar-height";
let observed: (() => void)[] = [];
beforeEach(() => {
  observed = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly cb: () => void) {}
      observe() {
        observed.push(this.cb);
        this.cb();
      }
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    return { height: this.classList.contains("decision-bar") ? 111 : 0 } as DOMRect;
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.documentElement.style.removeProperty(VAR);
});

describe("R6-12f: nothing focused is drawn under the decision bar", () => {
  it.each([
    [ORG_A, ACTION_A1, 0],
    [ORG_B, ACTION_B1, 1],
  ])("org %s: the bar's height is kept while it shows, and dropped after", async (org, id, i) => {
    const orgs = twoOrgs();
    Object.assign(orgs[i]?.actions[0] ?? {}, { content: { summary: `post of ${org}` } });
    const fake = createFakeApi(orgs);
    fake.signInAs(org);
    const { unmount } = render(<ActionDetail api={fake} id={id} />);
    await screen.findByRole("button", { name: "Approve this version" });
    expect(document.documentElement.style.getPropertyValue(VAR)).toBe("111px");
    unmount();
    expect(document.documentElement.style.getPropertyValue(VAR)).toBe("");
  });

  it("the page's scroll padding takes the bar's height above the tab bar", () => {
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "src", "styles.css"),
      "utf8",
    );
    const rule = /\nhtml:has\(\.decision-bar\) \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule.replace(/\s+/g, " ")).toContain(
      "scroll-padding-block-end: calc( var(--lr-bottombar-height, 0px) + var(--lr-decision-bar-height, 0px) + var(--lr-space-2) );",
    );
  });
});
