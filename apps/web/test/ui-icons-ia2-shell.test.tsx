// IA v2 shell icons (C12's nav map and its amendment): every name the shell, the top bar and the
// drawer use exists, is drawn on the shared 24-unit grid with the shared stroke, and no two
// icons share a drawing.
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Icon, type IconName } from "../src/ui/Icon.js";

afterEach(cleanup);

const SHELL: IconName[] = [
  "chevrons-up-down",
  "flask-conical",
  "terminal",
  "users",
  "webhook",
  "book-open",
  "heart-pulse",
  "scroll-text",
  "panel-left-close",
  "panel-left-open",
  "user-round",
  "log-out",
  "play",
  "search",
  "menu",
  "chevron-right",
  "arrow-left",
];

const EARLIER: IconName[] = [
  "overview",
  "start",
  "activity",
  "approvals",
  "agents",
  "policy",
  "template",
  "verified",
  "budget",
  "wallet",
  "connections",
  "connectors",
  "notifications",
  "clients",
  "reports",
  "keys",
  "settings",
  "power",
];

const svgOf = (name: IconName) => {
  const { container } = render(<Icon name={name} />);
  const svg = container.querySelector("svg");
  if (!svg) throw new Error(`no svg for ${name}`);
  return svg;
};

describe("Icon: IA v2 shell names", () => {
  it.each(SHELL)("%s draws on the 24-unit grid with the shared stroke", (name) => {
    const svg = svgOf(name);
    expect(svg.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(svg.getAttribute("width")).toBe("16");
    expect(svg.getAttribute("stroke")).toBe("currentColor");
    expect(svg.getAttribute("stroke-width")).toBe("2");
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.children.length).toBeGreaterThan(0);
  });

  it("no two icons, old or new, share a drawing", () => {
    const seen = new Map<string, IconName>();
    for (const name of [...EARLIER, ...SHELL]) {
      const marks = svgOf(name).innerHTML;
      cleanup();
      expect(seen.get(marks), `${name} draws the same as ${seen.get(marks) ?? ""}`).toBeUndefined();
      seen.set(marks, name);
    }
  });

  it("Members (users) is not the Clients mark", () => {
    const members = svgOf("users").innerHTML;
    cleanup();
    expect(members).not.toBe(svgOf("clients").innerHTML);
  });
});
