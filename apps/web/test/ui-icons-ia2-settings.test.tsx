// IA v2 Settings and context icons (C12's amendment 7860429603: "can come with PR2 and PR3"):
// each name exists, is drawn on the shared 24-unit grid with the shared stroke, and no two icons,
// old or new, share a drawing.
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Icon, type IconName } from "../src/ui/Icon.js";

afterEach(cleanup);

const SETTINGS = [
  "palette",
  "user-check",
  "log-in",
  "monitor-smartphone",
  "mail",
  "building-2",
  "copy",
  "download",
  "triangle-alert",
] as const satisfies readonly IconName[];

const svgOf = (name: IconName) => {
  const { container } = render(<Icon name={name} />);
  const svg = container.querySelector("svg");
  if (!svg) throw new Error(`no svg for ${name}`);
  return svg;
};

describe("Icon: IA v2 Settings names", () => {
  it.each(SETTINGS)("%s draws on the 24-unit grid with the shared stroke", (name) => {
    const svg = svgOf(name);
    expect(svg.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(svg.getAttribute("width")).toBe("16");
    expect(svg.getAttribute("stroke")).toBe("currentColor");
    expect(svg.getAttribute("stroke-width")).toBe("2");
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.children.length).toBeGreaterThan(0);
  });

  it("no two icons, old or new, share a drawing", async () => {
    const { ICON_NAMES } = await import("../src/ui/Icon.js");
    const seen = new Map<string, IconName>();
    for (const name of ICON_NAMES) {
      const marks = svgOf(name).innerHTML;
      cleanup();
      expect(seen.get(marks), `${name} draws the same as ${seen.get(marks) ?? ""}`).toBeUndefined();
      seen.set(marks, name);
    }
    for (const name of SETTINGS) expect(ICON_NAMES).toContain(name);
  });

  it("Approval channels (notifications, a bell) and Account notifications (mail) differ", () => {
    const bell = svgOf("notifications").innerHTML;
    cleanup();
    expect(bell).not.toBe(svgOf("mail").innerHTML);
  });
});
