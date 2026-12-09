// #1053 (pattern 26, hard rule 6): the one time parser every judge reads a stamp with. Only an
// RFC 3339 string naming a real instant is a time; `Date.parse` would coerce anything else.
import { describe, expect, it } from "vitest";
import { isTime, parseTime } from "../src/common.js";

describe("parseTime", () => {
  it("reads RFC 3339 with Z or an offset, with or without a fraction", () => {
    expect(parseTime("2026-12-09T12:05:00.000Z")).toBe(Date.UTC(2026, 11, 9, 12, 5));
    expect(parseTime("2026-12-09T12:05:00Z")).toBe(Date.UTC(2026, 11, 9, 12, 5));
    expect(parseTime("2026-12-09T19:05:00+07:00")).toBe(Date.UTC(2026, 11, 9, 12, 5));
    expect(parseTime("2026-12-09T12:05:00.123456Z")).toBe(Date.UTC(2026, 11, 9, 12, 5, 0, 123));
    expect(parseTime("2024-02-29T00:00:00Z")).toBe(Date.UTC(2024, 1, 29));
    expect(parseTime("2000-02-29T00:00:00Z")).toBe(Date.UTC(2000, 1, 29));
    expect(isTime("2026-12-09T12:05:00Z")).toBe(true);
  });

  it("anything that is not a string is NaN, even what Date.parse would coerce into a time", () => {
    const t = "2026-12-09T12:05:00.000Z";
    for (const v of [
      2027,
      Date.parse(t),
      [t],
      [],
      {},
      { at: t },
      { toString: () => t },
      new Date(t),
      null,
      undefined,
      true,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      10n,
    ]) {
      expect(parseTime(v), String(v)).toBeNaN();
      expect(isTime(v)).toBe(false);
    }
  });

  it("a string in another spelling, or naming no real instant, is NaN", () => {
    for (const v of [
      "",
      "NaN",
      "not a time",
      "2027",
      "2026-12-09",
      "Dec 25 2027",
      "Wed, 09 Dec 2026 12:05:00 GMT",
      "2026-12-09 12:05:00Z",
      "2026-12-09t12:05:00z",
      "2026-12-09T12:05Z",
      "2026-12-09T12:05:00",
      "2026-12-09T12:05:00+0700",
      " 2026-12-09T12:05:00Z",
      "2026-12-09T12:05:00Z ",
      "+275760-09-13T00:00:00.001Z",
      "-271821-04-20T00:00:00.000Z",
      "2026-02-30T00:00:00Z", // Date.parse rolls it into March
      "2025-02-29T00:00:00Z",
      "1900-02-29T00:00:00Z",
      "2026-04-31T00:00:00Z",
      "2026-00-10T00:00:00Z",
      "2026-13-01T00:00:00Z",
      "2026-12-00T00:00:00Z",
      "2026-12-09T24:00:00Z", // Date.parse reads it as the next midnight
      "2026-12-09T12:60:00Z",
      "2026-12-09T12:05:60Z",
      "2026-12-09T12:05:00+24:00",
      "2026-12-09T12:05:00+23:60",
      "２０２６-12-09T12:05:00Z",
    ]) {
      expect(parseTime(v), v).toBeNaN();
      expect(isTime(v), v).toBe(false);
    }
  });
});
