import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Sparkline, sparklinePath } from "../src/ui/Sparkline.js";
import { StatCard } from "../src/ui/StatCard.js";

afterEach(cleanup);

const css = readFileSync(join(import.meta.dirname, "..", "src", "ui", "stat.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

describe("sparklinePath", () => {
  it("spreads the points over the width; the highest touches the top, zero the bottom", () => {
    expect(sparklinePath([0n, 5n, 10n], 100, 20)).toBe("M0 20L50 10L100 0");
  });

  it("money stays bigint: values past 2^53 still scale exactly", () => {
    const big = 2n ** 60n;
    expect(sparklinePath([0n, big / 2n, big], 100, 20)).toBe("M0 20L50 10L100 0");
  });

  it("all zero: a flat line on the bottom, never a division by zero", () => {
    expect(sparklinePath([0n, 0n], 100, 20)).toBe("M0 20L100 20");
  });

  it("one point or none: no path", () => {
    expect(sparklinePath([3n], 100, 20)).toBe("");
    expect(sparklinePath([], 100, 20)).toBe("");
  });
});

describe("Sparkline", () => {
  it("is one image named by what it shows; the drawing itself is not read out", () => {
    render(<Sparkline values={[1n, 2n, 3n]} label="Actions, last 7 days: 1 to 3" />);
    const img = screen.getByRole("img", { name: "Actions, last 7 days: 1 to 3" });
    expect(img.tagName.toLowerCase()).toBe("svg");
    expect(img.querySelector("path")).not.toBeNull();
  });
});

describe("StatCard", () => {
  it("label and value, the value as given (the caller formats money)", () => {
    render(<StatCard label="Spent" value="12.40 USD" hint="of 50.00 USD budget" />);
    const card = screen.getByRole("group", { name: "Spent" });
    expect(card.querySelector(".lr-stat-value")?.textContent).toBe("12.40 USD");
    expect(card.textContent).toContain("of 50.00 USD budget");
  });

  it("while loading: a placeholder of the value's height, busy, no number shown", () => {
    render(<StatCard label="Verified" value={undefined} />);
    const card = screen.getByRole("group", { name: "Verified" });
    expect(card.getAttribute("aria-busy")).toBe("true");
    expect(card.querySelector(".lr-stat-value .lr-skeleton")).not.toBeNull();
  });

  it("a pending value says pending, never 0", () => {
    render(<StatCard label="Spent" value={null} />);
    expect(
      screen.getByRole("group", { name: "Spent" }).querySelector(".lr-stat-value")?.textContent,
    ).toBe("Pending");
  });

  it("the trend slot holds a sparkline", () => {
    render(
      <StatCard
        label="Actions"
        value="128"
        trend={<Sparkline values={[1n, 4n]} label="Actions, last 7 days: 1 to 4" />}
      />,
    );
    expect(screen.getByRole("img", { name: "Actions, last 7 days: 1 to 4" })).toBeTruthy();
  });
});

describe("stat.css", () => {
  it("reads tokens only: no raw colour", () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  });

  it("the value uses tabular figures, so a changing number does not shift", () => {
    expect(css).toMatch(/\.lr-stat-value\s*\{[^}]*font-variant-numeric:\s*tabular-nums/);
  });

  it("the value line has a fixed height: loaded or loading, nothing moves", () => {
    expect(css).toMatch(/\.lr-stat-value\s*\{[^}]*min-height:/);
  });
});
