import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { absoluteUtc, relative, Time } from "../src/ui/Time.js";

afterEach(cleanup);

const NOW = Date.parse("2026-12-18T06:41:00Z");
const at = (secondsAgo: number) => new Date(NOW - secondsAgo * 1000).toISOString();

describe("relative(): words for how long ago (or until)", () => {
  it.each([
    [10, "just now"],
    [-10, "just now"],
    [90, "2 minutes ago"],
    [60 * 44, "44 minutes ago"],
    [60 * 60 * 3, "3 hours ago"],
    [60 * 60 * 30, "yesterday"],
    [60 * 60 * 24 * 5, "5 days ago"],
    [-90, "in 2 minutes"],
    [-60 * 60 * 2, "in 2 hours"],
  ])("%i s ago reads %s", (s, words) => {
    expect(relative(at(s), NOW)).toBe(words);
  });

  it("a week or more reads as the date, not a count", () => {
    expect(relative(at(60 * 60 * 24 * 8), NOW)).toBe("10 Dec 2026");
  });
});

describe("absoluteUtc(): one fixed form, in UTC", () => {
  it("day, month, year and minute, marked UTC", () => {
    expect(absoluteUtc("2026-12-18T06:41:09Z")).toBe("18 Dec 2026, 06:41 UTC");
  });
});

describe("<Time>", () => {
  it("shows the relative words; the exact time is in dateTime and on hover", () => {
    render(<Time at="2026-12-18T03:41:00Z" now={NOW} />);
    const t = screen.getByText("3 hours ago");
    expect(t.tagName).toBe("TIME");
    expect(t.getAttribute("dateTime")).toBe("2026-12-18T03:41:00Z");
    expect(t.getAttribute("title")).toBe("18 Dec 2026, 03:41 UTC");
    expect(t.className).toContain("lr-time");
  });

  it("an unreadable time says so instead of showing a wrong one", () => {
    render(<Time at="not a time" now={NOW} />);
    const t = screen.getByText("time unknown");
    expect(t.tagName).toBe("SPAN");
    expect(t.getAttribute("title")).toBeNull();
  });
});
