import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Timeline, type StepState } from "../src/ui/Timeline.js";

afterEach(cleanup);

const marker = (state: StepState) => {
  render(<Timeline label="Steps" steps={[{ id: "s", label: "Step", state }]} />);
  const svg = screen.getByRole("listitem").querySelector("svg.lr-timeline-marker");
  const inner = [...(svg?.children ?? [])].map((c) =>
    c.tagName === "path" ? `path:${c.getAttribute("d") ?? ""}` : c.tagName,
  );
  cleanup();
  return inner;
};

describe("Timeline marker: the shape says the state (C7 nits on #1736)", () => {
  it("each state draws its own glyph inside the ring", () => {
    const shapes = (["done", "current", "failed", "unknown", "pending"] as const).map(marker);
    // Every marker starts with the ring.
    for (const s of shapes) expect(s[0]).toBe("circle");
    const [done, current, failed, unknown, pending] = shapes;
    expect(pending).toEqual(["circle"]); // the dashed ring alone
    expect(current).toEqual(["circle", "circle"]); // a dot inside
    expect(done?.[1]).toMatch(/^path:/);
    expect(failed?.[1]).toMatch(/^path:/);
    expect(unknown?.[1]).toMatch(/^path:/);
    // Check, cross and exclamation mark are three different drawings.
    expect(new Set([done?.[1], failed?.[1], unknown?.[1]]).size).toBe(3);
  });

  it("the time is read against `now` when given", () => {
    render(
      <Timeline
        label="Steps"
        now={Date.parse("2030-06-01T09:00:00Z")}
        steps={[{ id: "s", label: "Step", state: "done", at: "2030-06-01T06:00:00Z" }]}
      />,
    );
    expect(screen.getByRole("listitem").querySelector("time")?.textContent).toMatch(/^3 hours ago/);
  });

  it("the pending ring uses the strong border tone (WCAG 1.4.11: 3:1 for a graphic)", () => {
    const css = readFileSync(join(import.meta.dirname, "..", "src", "ui", "timeline.css"), "utf8");
    const rule = /\[data-state="pending"\] \.lr-timeline-marker \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toContain("stroke: var(--lr-color-border-strong)");
    expect(rule).toContain("stroke-dasharray");
  });
});
