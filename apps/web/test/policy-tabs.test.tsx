// Policies' tabs (C12's nav map §1, IA v2): Policy, Preview and, behind VITE_POLICY_TEMPLATES,
// Templates. Links in a navigation, one marked as the current page; a hidden tab is not rendered.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PolicyTabs } from "../src/PolicyTabs.js";

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  window.history.replaceState(null, "", "/");
});

const at = (path: string) => {
  window.history.replaceState(null, "", path);
};
const nav = () => screen.getByRole("navigation", { name: "Policies" });
const names = () =>
  within(nav())
    .getAllByRole("link")
    .map((a) => a.textContent);
const current = () =>
  within(nav())
    .getAllByRole("link")
    .filter((a) => a.getAttribute("aria-current") === "page")
    .map((a) => a.textContent);

describe("Policies tabs", () => {
  it("templates off: Policy and Preview only, and Templates is not rendered", () => {
    at("/policies");
    render(<PolicyTabs />);
    expect(names()).toEqual(["Policy", "Preview"]);
    expect(screen.queryByText("Templates")).toBeNull();
  });

  it.each([
    ["/policies", "Policy"],
    ["/policies/preview", "Preview"],
    ["/policies/templates", "Templates"],
  ])("templates on, at %s: three tabs, %s is the one current page", (path, tab) => {
    vi.stubEnv("VITE_POLICY_TEMPLATES", "1");
    at(path);
    render(<PolicyTabs />);
    expect(names()).toEqual(["Policy", "Preview", "Templates"]);
    expect(current()).toEqual([tab]);
    const hrefs = within(nav())
      .getAllByRole("link")
      .map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual(["/policies", "/policies/preview", "/policies/templates"]);
  });

  it("every tab carries a 16px icon, hidden from assistive tech", () => {
    vi.stubEnv("VITE_POLICY_TEMPLATES", "1");
    at("/policies");
    render(<PolicyTabs />);
    for (const a of within(nav()).getAllByRole("link")) {
      const svg = a.querySelector("svg");
      expect(svg?.getAttribute("width")).toBe("16");
      expect(svg?.getAttribute("aria-hidden")).toBe("true");
    }
  });

  it("a click moves within the app and marks the new tab", () => {
    at("/policies");
    render(<PolicyTabs />);
    act(() => {
      fireEvent.click(within(nav()).getByRole("link", { name: "Preview" }));
    });
    expect(window.location.pathname).toBe("/policies/preview");
    expect(current()).toEqual(["Preview"]);
  });

  it("the current tab is in ink over a 2px accent bar; tabs are 44px tall", () => {
    const css = readFileSync(join(import.meta.dirname, "..", "src", "policy-tabs.css"), "utf8");
    expect(css).toMatch(/\.policy-tab \{[^}]*min-height: 44px;/);
    expect(css).toMatch(
      /\.policy-tab\[aria-current="page"\]::after \{\s*transform: scaleX\(1\);\s*\}/,
    );
  });
});
