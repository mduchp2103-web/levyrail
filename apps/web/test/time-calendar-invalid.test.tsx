import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AbsoluteTime, Time, utcText } from "../src/ui/Time.js";

afterEach(cleanup);

/**
 * T18 (ops #2 8053643508), the ui/Time.tsx half: a time with a day or hour that does not exist is
 * shown as given, never rolled over into a confident wrong date.
 */
const NOT_A_TIME = [
  "2026-02-30T10:00:00Z",
  "2026-04-31T10:00:00Z",
  "2026-02-29T10:00:00Z", // 2026 is not a leap year
  "2026-01-01T24:00:00Z",
  "2026-01-01T10:60:00Z",
  "2026-01-01T10:00:60Z",
  "2026-13-01T10:00:00Z",
  "2026-00-10T10:00:00Z",
  "2026-01-00T10:00:00Z",
  "2026-01-01T10:00:00+24:00",
  "2026-01-01T10:00:00+02:60",
];

const A_TIME: [string, string][] = [
  ["2028-02-29T10:00:00Z", "29 Feb 2028, 10:00 UTC"], // a leap year
  ["2000-02-29T00:00:00Z", "29 Feb 2000, 00:00 UTC"], // divisible by 400
  ["2026-04-30T23:59:59Z", "30 Apr 2026, 23:59 UTC"],
  ["2026-01-01T00:30:00+02:00", "31 Dec 2025, 22:30 UTC"], // an offset across midnight
  ["2026-12-31T23:59:59.123456-05:00", "1 Jan 2027, 04:59 UTC"],
];

describe("a calendar-invalid time is shown as given", () => {
  it.each(NOT_A_TIME)("%s", (at) => {
    expect(utcText(at)).toBe(at);
    const { container, unmount } = render(<AbsoluteTime at={at} />);
    expect(container.textContent).toBe(at);
    expect(container.querySelector("time")).toBeNull();
    unmount();
    const r = render(<Time at={at} now={Date.parse("2026-06-01T00:00:00Z")} />);
    expect(r.container.textContent).toBe("time unknown");
  });

  it("1900 is not a leap year", () => {
    expect(utcText("1900-02-29T10:00:00Z")).toBe("1900-02-29T10:00:00Z");
  });
});

describe("a real time still reads as a date", () => {
  it.each(A_TIME)("%s reads %s", (at, text) => {
    expect(utcText(at)).toBe(text);
    const { container } = render(<AbsoluteTime at={at} />);
    expect(container.querySelector("time")?.getAttribute("dateTime")).toBe(at);
  });
});
