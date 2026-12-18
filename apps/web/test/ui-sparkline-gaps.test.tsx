// A null in a sparkline is a position with nothing to measure (a day with no finished actions):
// the line breaks there, and nothing is drawn as zero (C5's ask for #1779).
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Sparkline, sparklineArea, sparklineDots, sparklinePath } from "../src/ui/Sparkline.js";

afterEach(cleanup);

describe("sparklinePath with gaps", () => {
  it("a null breaks the line into two runs and keeps its position", () => {
    // Five positions over 100: x = 0, 25, 50, 75, 100. The null at 50 is skipped, not zero.
    expect(sparklinePath([0n, 10n, null, 10n, 0n], 100, 20)).toBe("M0 20L25 0M75 0L100 20");
  });

  it("a value alone between gaps is a dot (a zero-length segment)", () => {
    expect(sparklinePath([10n, null, 5n, null, 10n], 100, 20)).toBe("M0 0h0M50 10h0M100 0h0");
  });

  it("leading and trailing nulls keep the known values at their own positions", () => {
    expect(sparklinePath([null, 0n, 10n, null], 90, 20)).toBe("M30 20L60 0");
  });

  it("the highest known value sets the scale; nulls do not count as zero or as values", () => {
    expect(sparklinePath([null, 4n, 8n], 100, 20)).toBe("M50 10L100 0");
  });

  it("fewer than two known values draw nothing", () => {
    expect(sparklinePath([null, 3n, null], 100, 20)).toBe("");
    expect(sparklinePath([null, null], 100, 20)).toBe("");
  });

  it("without nulls the path is the same as before", () => {
    expect(sparklinePath([0n, 5n, 10n], 100, 20)).toBe("M0 20L50 10L100 0");
  });
});

describe("sparklineArea with gaps", () => {
  it("fills under each run of two or more values only; the gap and a lone dot stay empty", () => {
    expect(sparklineArea([0n, 10n, null, 10n, 0n], 100, 20)).toBe(
      "M0 20L25 0L25 20L0 20ZM75 0L100 20L100 20L75 20Z",
    );
    // The scale is set by 10 (the highest known value), so 5 and 8 sit at 10 and 4.
    expect(sparklineArea([10n, null, 5n, 8n], 90, 20)).toBe("M60 10L90 4L90 20L60 20Z");
  });

  it("without nulls the area is the line closed along the bottom, as before", () => {
    expect(sparklineArea([0n, 5n, 10n], 100, 20)).toBe("M0 20L50 10L100 0L100 20L0 20Z");
  });
});

describe("Sparkline with gaps", () => {
  it("draws the broken line and its label, with no area when no run has two values", () => {
    render(
      <Sparkline values={[10n, null, 5n]} label="Verified share per day: 100 %, none, 50 %" />,
    );
    const img = screen.getByRole("img", { name: "Verified share per day: 100 %, none, 50 %" });
    expect(img.querySelector(".lr-sparkline-line")?.getAttribute("d")).toBe("M0 0h0M100 14h0");
    expect(img.querySelector(".lr-sparkline-area")).toBeNull();
    expect(img.querySelector(".lr-sparkline-dot")?.getAttribute("d")).toBe("M0 0h0M100 14h0");
  });

  it("a line without lone values has no dot layer", () => {
    render(<Sparkline values={[1n, 2n, null, 3n, 4n]} label="two runs" />);
    expect(
      screen.getByRole("img", { name: "two runs" }).querySelector(".lr-sparkline-dot"),
    ).toBeNull();
  });
});

describe("sparklineDots", () => {
  it("holds only the values alone between gaps, not the runs", () => {
    expect(sparklineDots([0n, 10n, null, 5n, null, 10n, 0n], 60, 20)).toBe("M30 10h0");
  });

  it("the dot is drawn wide and round, so a single day is visible", () => {
    const css = readFileSync(join(import.meta.dirname, "..", "src", "ui", "stat.css"), "utf8");
    const rule = /\.lr-sparkline-dot \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/stroke-linecap:\s*round/);
    expect(rule).toMatch(/stroke-width:\s*5px/);
  });
});
