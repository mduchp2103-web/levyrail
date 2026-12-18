import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Sidebar } from "../src/ui/Sidebar.js";
import { TopBar } from "../src/ui/TopBar.js";
import { initials, WorkspaceSwitcher } from "../src/ui/WorkspaceSwitcher.js";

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

describe("Sidebar, spec v1", () => {
  it("the workspace switcher sits at the top of the column, before the sections", () => {
    render(
      <Sidebar
        brand="Levyrail"
        workspace={<button type="button">Workspace: Acme</button>}
        sections={SECTIONS}
      />,
    );
    const ws = screen.getByRole("button", { name: "Workspace: Acme" });
    const nav = screen.getByRole("navigation", { name: "Sections" });
    expect(ws.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(nav.contains(ws)).toBe(false);
  });

  it("an item's count is shown and is part of the link's name, with what it counts", () => {
    render(
      <Sidebar
        brand="Levyrail"
        sections={[
          {
            id: "activity",
            label: "Activity",
            items: [{ href: "/", label: "Activity", count: { n: 3, label: "waiting" } }],
          },
        ]}
      />,
    );
    const link = screen.getByRole("link", { name: "Activity, 3 waiting" });
    expect(link.querySelector(".lr-nav-count")?.textContent).toBe("3");
  });

  it("a count of 0 is not shown", () => {
    render(
      <Sidebar
        brand="Levyrail"
        sections={[
          {
            id: "activity",
            label: "Activity",
            items: [{ href: "/", label: "Activity", count: { n: 0, label: "waiting" } }],
          },
        ]}
      />,
    );
    expect(
      screen.getByRole("link", { name: "Activity" }).querySelector(".lr-nav-count"),
    ).toBeNull();
  });

  it("each label is its own element, so the rail can show it as a tooltip and keep the name", () => {
    render(<Sidebar brand="Levyrail" sections={SECTIONS} />);
    const link = screen.getByRole("link", { name: "Report" });
    expect(link.querySelector(".lr-nav-label")?.textContent).toBe("Report");
  });

  it("shell.css: 240 px column from 1100 px, an icon rail from 960 to 1099 px, a white column", () => {
    const css = read("shell.css");
    const tokens = readFileSync(
      join(import.meta.dirname, "..", "src", "design", "tokens.css"),
      "utf8",
    );
    expect(tokens).toMatch(/--lr-sidebar-width:\s*240px/);
    expect(tokens).toMatch(/--lr-sidebar-rail:\s*\d+px/);
    const rail = css.slice(css.indexOf("@media (min-width: 960px) and (max-width: 1099px)"));
    expect(css).toContain("@media (min-width: 960px) and (max-width: 1099px)");
    expect(rail).toMatch(/grid-template-columns:\s*var\(--lr-sidebar-rail\)/);
    // In the rail the label becomes a tooltip: out of the flow, shown on hover and focus.
    expect(rail).toMatch(/\.lr-app-side[^{]*\.lr-nav-label\s*\{[^}]*position:\s*absolute/);
    expect(rail).toMatch(/\.lr-app-side[^{]*:(hover|focus-visible)[^{]*\.lr-nav-label/);
    expect(css).toMatch(/\.lr-sidebar\s*\{[^}]*background:\s*var\(--lr-color-surface\)/);
  });
});

describe("Sidebar, every modified or non-left click", () => {
  it("Shift, Alt and a middle click stay the browser's too", () => {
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
    fireEvent.click(report, { shiftKey: true });
    fireEvent.click(report, { altKey: true });
    fireEvent.click(report, { button: 1 });
    expect(seen).toEqual([]);
  });

  it("every nav link is one tap target high (the token), not a denser 40px", () => {
    const css = read("shell.css");
    expect(css).toMatch(/\.lr-nav-link\.lr-nav-link\s*\{[^}]*min-height:\s*var\(--lr-tap-target\)/);
    expect(css).not.toMatch(/min-height:\s*40px/);
  });
});

describe("Sidebar rail tooltips (WCAG 1.4.13)", () => {
  it("Escape hides the tooltips until the focus or the pointer moves on", () => {
    render(<Sidebar brand="Levyrail" sections={SECTIONS} />);
    const nav = screen.getByRole("navigation", { name: "Sections" });
    const report = screen.getByRole("link", { name: "Report" });
    fireEvent.keyDown(report, { key: "Escape" });
    expect(nav.classList.contains("lr-sidebar-nav--hush")).toBe(true);
    fireEvent.focusIn(screen.getByRole("link", { name: "Approvals" }));
    expect(nav.classList.contains("lr-sidebar-nav--hush")).toBe(false);
    fireEvent.keyDown(report, { key: "Escape" });
    fireEvent.pointerOver(screen.getByRole("link", { name: "Approvals" }));
    expect(nav.classList.contains("lr-sidebar-nav--hush")).toBe(false);
  });

  it("after Escape, the pointer moving within the same link keeps them hidden; another link shows them", () => {
    render(<Sidebar brand="Levyrail" sections={SECTIONS} />);
    const nav = screen.getByRole("navigation", { name: "Sections" });
    const report = screen.getByRole("link", { name: "Report" });
    const label = report.querySelector(".lr-nav-label");
    fireEvent.pointerOver(report);
    fireEvent.keyDown(document.body, { key: "Escape" });
    fireEvent.pointerOver(label ?? report);
    expect(nav.classList.contains("lr-sidebar-nav--hush")).toBe(true);
    fireEvent.pointerOver(screen.getByRole("link", { name: "Approvals" }));
    expect(nav.classList.contains("lr-sidebar-nav--hush")).toBe(false);
  });

  it("Escape hides them while only the pointer rests on one (the focus elsewhere)", () => {
    render(<Sidebar brand="Levyrail" sections={SECTIONS} />);
    const nav = screen.getByRole("navigation", { name: "Sections" });
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(nav.classList.contains("lr-sidebar-nav--hush")).toBe(true);
  });

  it("shell.css: hushed tooltips are hidden; a tooltip can be hovered (no gap, takes the pointer)", () => {
    const css = read("shell.css");
    const rail = css.slice(css.indexOf("@media (min-width: 960px) and (max-width: 1099px)"));
    expect(rail).toMatch(/\.lr-sidebar-nav--hush[^{]*\.lr-nav-label\s*\{[^}]*opacity:\s*0/);
    const label = /\.lr-app-side \.lr-nav-label\s*\{([^}]*)\}/.exec(rail)?.[1] ?? "";
    expect(label).toMatch(/left:\s*100%/);
    expect(label).not.toMatch(/visibility|display:\s*none/); // it stays the link's name
    expect(rail).toMatch(/:focus-visible \.lr-nav-label\s*\{[^}]*pointer-events:\s*auto/);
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

describe("TopBar, spec v1", () => {
  it("a breadcrumb: the trail as links, the current page last and marked", () => {
    render(<TopBar title="Webhooks" breadcrumb={[{ href: "/settings", label: "Settings" }]} />);
    const trail = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(within(trail).getByRole("link", { name: "Settings" }).getAttribute("href")).toBe(
      "/settings",
    );
    const items = within(trail).getAllByRole("listitem");
    expect(items.at(-1)?.textContent).toBe("Webhooks");
    expect(items.at(-1)?.querySelector("[aria-current='page']")).not.toBeNull();
  });

  it("the environment is a pill with its word", () => {
    render(<TopBar title="Overview" environment={{ label: "Sandbox", tone: "info" }} />);
    const pill = screen.getByText("Sandbox");
    expect(pill.closest(".lr-badge")?.classList.contains("lr-badge--info")).toBe(true);
  });

  it("the kill switch is always a named danger button that asks the caller (a confirm sheet)", () => {
    let pressed = 0;
    render(
      <TopBar
        title="Overview"
        killSwitch={{
          onPress: () => {
            pressed++;
          },
        }}
      />,
    );
    const kill = screen.getByRole("button", { name: "Kill switch" });
    expect(kill.className).toContain("lr-btn--danger");
    expect(kill.getAttribute("aria-haspopup")).toBe("dialog");
    fireEvent.click(kill);
    expect(pressed).toBe(1);
  });

  it("when the kill switch is on, the button says so", () => {
    render(<TopBar title="Overview" killSwitch={{ onPress: () => undefined, on: true }} />);
    expect(screen.getByRole("button", { name: "Kill switch is on" })).toBeTruthy();
  });

  it("the account menu sits at the end", () => {
    render(<TopBar title="Overview" account={<button type="button">Account</button>} />);
    const bar = screen.getByRole("button", { name: "Account" }).closest(".lr-topbar");
    expect(bar?.lastElementChild?.contains(screen.getByRole("button", { name: "Account" }))).toBe(
      true,
    );
  });
});

const SPACES = [
  { id: "a", name: "Acme Bakery", detail: "acme.example" },
  { id: "b", name: "Blue river studio" },
];

describe("WorkspaceSwitcher", () => {
  it("initials: up to two letters, upper case", () => {
    expect(initials("Acme Bakery")).toBe("AB");
    expect(initials("  blue  river studio ")).toBe("BR");
    expect(initials("x")).toBe("X");
  });

  it("names the current workspace; opens on the current one; Escape closes it and returns the focus", () => {
    render(<WorkspaceSwitcher workspaces={SPACES} currentId="a" onSelect={() => undefined} />);
    const button = screen.getByRole("button", { name: /Workspace: Acme Bakery/ });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    const panel = screen.getByRole("group", { name: "Workspaces" });
    expect(document.activeElement).toBe(within(panel).getByRole("button", { name: /Acme Bakery/ }));
    expect(document.activeElement?.getAttribute("aria-current")).toBe("true");
    fireEvent.keyDown(document.activeElement ?? panel, { key: "Escape" });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(button);
  });

  it("choosing another workspace calls onSelect once; choosing the current one does not", () => {
    const chosen: string[] = [];
    render(
      <WorkspaceSwitcher workspaces={SPACES} currentId="a" onSelect={(id) => chosen.push(id)} />,
    );
    const button = screen.getByRole("button", { name: /Workspace:/ });
    fireEvent.click(button);
    fireEvent.click(screen.getByRole("button", { name: /Acme Bakery, acme\.example/ }));
    fireEvent.click(button);
    fireEvent.click(screen.getByRole("button", { name: /Blue river studio/ }));
    expect(chosen).toEqual(["b"]);
  });

  it("a press outside closes it", () => {
    render(
      <>
        <p>Outside</p>
        <WorkspaceSwitcher workspaces={SPACES} currentId="a" onSelect={() => undefined} />
      </>,
    );
    const button = screen.getByRole("button", { name: /Workspace:/ });
    fireEvent.click(button);
    fireEvent.pointerDown(screen.getByText("Outside"));
    expect(button.getAttribute("aria-expanded")).toBe("false");
  });

  it("Tab out of the open panel closes it; moving within it does not", () => {
    render(
      <>
        <WorkspaceSwitcher workspaces={SPACES} currentId="a" onSelect={() => undefined} />
        <a href="/next">Next</a>
      </>,
    );
    const button = screen.getByRole("button", { name: /Workspace:/ });
    fireEvent.click(button);
    const panel = screen.getByRole("group", { name: "Workspaces" });
    const [first, second] = within(panel).getAllByRole("button");
    fireEvent.blur(first ?? panel, { relatedTarget: second });
    expect(button.getAttribute("aria-expanded")).toBe("true");
    fireEvent.blur(second ?? panel, { relatedTarget: screen.getByRole("link", { name: "Next" }) });
    expect(button.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("WorkspaceSwitcher in the Sidebar", () => {
  it("sits in the workspace slot, under the brand and above the sections", () => {
    render(
      <Sidebar
        brand="Levyrail"
        workspace={
          <WorkspaceSwitcher workspaces={SPACES} currentId="a" onSelect={() => undefined} />
        }
        sections={SECTIONS}
      />,
    );
    const button = screen.getByRole("button", { name: /Workspace: Acme Bakery/ });
    const slot = button.closest(".lr-sidebar-workspace");
    expect(slot).not.toBeNull();
    const nav = screen.getByRole("navigation", { name: "Sections" });
    expect(slot?.compareDocumentPosition(nav) === Node.DOCUMENT_POSITION_FOLLOWING).toBe(true);
  });

  it("switcher.css: full width in the column; in the rail the avatar alone, the name kept, the panel beside it", () => {
    const css = read("switcher.css");
    expect(css).toMatch(
      /\.lr-sidebar-workspace \.lr-switcher-button\.lr-switcher-button\s*\{[^}]*width:\s*100%/,
    );
    const rail = css.slice(css.indexOf("@media (min-width: 960px) and (max-width: 1099px)"));
    expect(rail.length).toBeGreaterThan(60);
    expect(rail).toMatch(/\.lr-app-side \.lr-switcher-name[^{]*\{[^}]*clip-path:\s*inset\(50%\)/);
    expect(rail).not.toMatch(/display:\s*none|visibility:\s*hidden/);
    expect(rail).toMatch(/\.lr-app-side \.lr-switcher-panel\s*\{[^}]*left:\s*calc\(100%/);
  });
});

describe.each(["shell.css", "switcher.css"])("%s", (file) => {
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
