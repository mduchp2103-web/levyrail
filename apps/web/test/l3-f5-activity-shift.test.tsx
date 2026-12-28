// L3-F5 (C12, round 5): on a phone Activity moved twice while it loaded. The week's chart drew as
// an empty 205px box and grew to 228px; the filter's hint changed its words when the first types
// landed and its line count with them, so the tabs below moved down, then up. The chart's place
// is a skeleton with a status line, 228px below 480px; the hint keeps two lines' place there, over
// the one-line rule a lazy page loads later. Two workspaces.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActivityVerdicts } from "../src/ActivityVerdicts.js";
import type { VerifiedRateApi } from "../src/verified-rate.js";

afterEach(cleanup);

const here = dirname(fileURLToPath(import.meta.url));
const css = (f: string) =>
  readFileSync(join(here, "../src", f), "utf8").replace(/\/\*[^]*?\*\//g, "");
const phone = (sheet: string) =>
  [...sheet.matchAll(/@media \(max-width: 479px\) \{([^]*?)\n\}/g)].map((m) => m[1]).join("\n");

describe.each(["a", "b"])("Activity while it loads (org %s)", () => {
  it("the chart's place is a skeleton with a status line", () => {
    const never: VerifiedRateApi = { verifiedRates: () => new Promise(() => undefined) };
    render(<ActivityVerdicts api={never} now={() => new Date("2026-12-28T10:00:00Z")} />);
    expect(document.querySelector(".activity-verdicts-wait.lr-skeleton")).not.toBeNull();
    expect(screen.getByRole("status").textContent).toBe("Loading the last 7 days.");
  });
});

it("below 480px the chart's box is the drawn chart's 228px", () => {
  expect(phone(css("v3-pages.css"))).toMatch(/\.activity-verdicts \{\s*min-height: 228px;/);
});

it("below 480px the hint keeps two lines, over ui/stat.css's one-line hint", () => {
  expect(phone(css("styles.css"))).toMatch(
    /\.activity-filters > \.activity-type-hint\.lr-stat-hint \{\s*min-height: 2\.8em;/,
  );
});
