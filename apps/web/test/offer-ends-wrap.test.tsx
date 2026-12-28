// C7's nit on #2713, C12 8146491570: "in 3 days · 30 Dec 2026, 23:48 UTC" was one unbreakable run,
// so at 320 px the Overview's table scrolled sideways. With the instant in sight, the line may now
// break before " · ", and never inside the words or the instant. Without it, nothing changes.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Time } from "../src/ui/Time.js";

afterEach(cleanup);

const css = readFileSync(join(__dirname, "../src/ui/ui.css"), "utf8");
const rule = (selector: string) => {
  const at = css.indexOf(`${selector} {`);
  return at < 0 ? "" : css.slice(at, css.indexOf("}", at));
};

describe.each([
  ["2026-12-30T23:48:00Z", "30 Dec 2026, 23:48 UTC"],
  ["2027-01-02T17:45:00Z", "2 Jan 2027, 17:45 UTC"],
])("an exact time in sight (%s)", (at, exact) => {
  it("may break before the dot, and keeps each part whole", () => {
    render(<Time at={at} now={Date.parse("2026-12-28T00:00:00Z")} exact />);
    const time = document.querySelector("time");
    expect(time?.className).toBe("lr-time lr-time--exact");
    const [words, gap, shown] = [...(time?.childNodes ?? [])];
    expect((words as HTMLElement).className).toBe("lr-time-words");
    expect(gap?.nodeType).toBe(Node.TEXT_NODE);
    expect(gap?.textContent).toBe(" ");
    expect((shown as HTMLElement).className).toBe("lr-time-exact");
    expect(shown?.textContent).toBe(`· ${exact}`);
    expect(time?.textContent).toBe(`${words?.textContent} · ${exact}`);
  });
});

it("the styles let only the gap break", () => {
  expect(rule(".lr-time.lr-time--exact")).toContain("white-space: normal");
  expect(rule(".lr-time-words")).toContain("white-space: nowrap");
  expect(rule(".lr-time-exact")).toContain("white-space: nowrap");
});

it("a time without `exact` is unchanged: one run, no part in sight", () => {
  render(<Time at="2026-12-30T23:48:00Z" now={Date.parse("2026-12-28T00:00:00Z")} />);
  expect(document.querySelector("time")?.className).toBe("lr-time");
  expect(document.querySelector(".lr-time-words")).toBeNull();
});
