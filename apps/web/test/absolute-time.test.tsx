// `AbsoluteTime` (ui/Time.tsx): a record's time, exact and readable. One check with `Time`
// (`readable()`), so the two never disagree: an RFC 3339 instant is a <time dateTime> reading
// "18 Dec 2026, 06:41 UTC"; anything else is shown as given, in a <span>, with no dateTime.
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AbsoluteTime } from "../src/ui/Time.js";

afterEach(cleanup);

describe("AbsoluteTime", () => {
  it.each([
    ["an instant", "2026-12-18T06:41:00Z", "18 Dec 2026, 06:41 UTC"],
    ["a fractional instant", "2026-12-18T06:41:07.123Z", "18 Dec 2026, 06:41 UTC"],
    [
      "an instant with an offset, read in UTC",
      "2026-12-18T07:41:00+01:00",
      "18 Dec 2026, 06:41 UTC",
    ],
  ])("%s is a <time> with its exact UTC words and no title", (_name, at, words) => {
    const { container } = render(<AbsoluteTime at={at} />);
    const t = container.querySelector("time");
    expect(t?.getAttribute("datetime")).toBe(at);
    expect(t?.textContent).toBe(words);
    expect(t?.hasAttribute("title")).toBe(false);
  });

  it.each([
    ["a date only", "2026-12-18"],
    ["a month and day", "Dec 18"],
    ["a number", "1"],
    ["garbage", "not a time"],
  ])("%s is shown as given, in a <span>, with no <time>", (_name, at) => {
    const { container } = render(<AbsoluteTime at={at} />);
    expect(container.querySelector("time")).toBeNull();
    expect(container.querySelector("span")?.textContent).toBe(at);
  });
});
