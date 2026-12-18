// StatCard keeps its height when the data arrives: Lighthouse mobile measured a layout shift of
// 0.107 on the Overview, from the cards' hint lines and figure line growing after loading.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { StatCard } from "../src/ui/StatCard.js";

afterEach(cleanup);

const css = readFileSync(join(import.meta.dirname, "..", "src", "ui", "stat.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);
const rule = (selector: string) =>
  new RegExp(`${selector.replace(/[.]/g, "\\.")} \\{([^}]*)\\}`).exec(css)?.[1] ?? "";
const card = (name: string) => screen.getByRole("group", { name });

describe("StatCard keeps its room while loading", () => {
  it("the hint line is there before its text, and one line tall", () => {
    render(<StatCard label="Spent" value={undefined} />);
    const hint = card("Spent").querySelector(".lr-stat-hint");
    expect(hint).not.toBeNull();
    expect(hint?.textContent).toBe("");
    expect(rule(".lr-stat-hint.lr-stat-hint")).toMatch(/min-height:\s*1lh/);
  });

  it("reserveTrend keeps the trend row before the sparkline arrives", () => {
    render(<StatCard label="Actions, 7 days" value={undefined} reserveTrend />);
    const trend = card("Actions, 7 days").querySelector(".lr-stat-trend");
    expect(trend).not.toBeNull();
    expect(trend?.childElementCount).toBe(0);
    expect(rule(".lr-stat-trend")).toMatch(/min-height:\s*32px/);
  });

  it("a card with no trend and no reservation has no empty trend row", () => {
    render(<StatCard label="Waiting for you" value="3" hint="now" />);
    expect(card("Waiting for you").querySelector(".lr-stat-trend")).toBeNull();
  });

  it("the figure's line is exactly the reserved 36px, text or placeholder", () => {
    const value = rule(".lr-stat-value.lr-stat-value");
    expect(value).toMatch(/min-height:\s*36px/);
    expect(value).toMatch(/line-height:\s*36px/);
  });
});
