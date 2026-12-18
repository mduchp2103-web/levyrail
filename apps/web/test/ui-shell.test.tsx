import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Sidebar } from "../src/ui/Sidebar.js";
import { TopBar } from "../src/ui/TopBar.js";

afterEach(cleanup);

const read = (f: string) =>
  readFileSync(join(import.meta.dirname, "..", "src", "ui", f), "utf8").replace(
    /\/\*[\s\S]*?\*\//g,
    "",
  );

const SECTIONS = [
  {
    id: "activity",
    label: "Activity",
    items: [
      { href: "/", label: "Approvals", current: true },
      { href: "/report", label: "Report" },
    ],
  },
];

describe("Sidebar", () => {
  it("is a named nav; each group is a list named by its label; the current page is marked", () => {
    render(
      <Sidebar
        brand="Levyrail"
        sections={SECTIONS}
        pinned={{ href: "/usage", label: "Usage and kill switch" }}
      />,
    );
    const nav = screen.getByRole("navigation", { name: "Sections" });
    const list = within(nav).getByRole("list", { name: "Activity" });
    expect(within(list).getByRole("link", { name: "Approvals" }).getAttribute("aria-current")).toBe(
      "page",
    );
    expect(
      within(list).getByRole("link", { name: "Report" }).getAttribute("aria-current"),
    ).toBeNull();
    expect(
      within(nav).getByRole("link", { name: "Usage and kill switch" }).getAttribute("href"),
    ).toBe("/usage");
  });

  it("a plain click goes through onNavigate; a modified click stays the browser's", () => {
    const seen: string[] = [];
    render(
      <Sidebar
        brand="Levyrail"
        sections={SECTIONS}
        onNavigate={(href, e) => {
          e.preventDefault();
          seen.push(href);
        }}
      />,
    );
    const report = screen.getByRole("link", { name: "Report" });
    fireEvent.click(report, { ctrlKey: true });
    fireEvent.click(report, { metaKey: true });
    expect(seen).toEqual([]);
    fireEvent.click(report);
    expect(seen).toEqual(["/report"]);
  });
});

describe("TopBar", () => {
  it("the menu button says whether the drawer is open and which nav it controls", () => {
    let toggled = 0;
    render(
      <TopBar
        title="Approvals"
        menu={{
          open: false,
          onToggle: () => {
            toggled++;
          },
          controls: "sections",
        }}
      />,
    );
    const menu = screen.getByRole("button", { name: "Menu" });
    expect(menu.getAttribute("aria-expanded")).toBe("false");
    expect(menu.getAttribute("aria-controls")).toBe("sections");
    fireEvent.click(menu);
    expect(toggled).toBe(1);
  });
});

describe.each(["shell.css"])("%s", (file) => {
  const css = read(file);
  it("reads tokens only: no raw colour", () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  });
  it("animates transform and opacity only; a keyframe animation stops under reduced motion", () => {
    const frames = [...css.matchAll(/@keyframes[^{]+\{([\s\S]*?)\n\}/g)];
    for (const m of frames)
      for (const p of (m[1] ?? "").matchAll(/([a-z-]+)\s*:/g))
        expect(p[1]).toMatch(/^(transform|opacity)$/);
    if (frames.length > 0)
      expect(css.slice(css.indexOf("prefers-reduced-motion"))).toMatch(/animation:\s*none/);
  });
});
