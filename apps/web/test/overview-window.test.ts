// The Overview's seven day windows never include an empty one (Codex V6, #1779): in the first
// second of a UTC day, today's window would be `since == until`, which the verified-rate API
// refuses; the seven days are then the seven whole days before it.
import { describe, expect, it } from "vitest";
import { lastSevenDays } from "../src/overview-stats.js";

const iso = (d: Date | undefined) => d?.toISOString();

describe("lastSevenDays at the edge of a UTC day", () => {
  it.each(["2026-12-18T00:00:00.000Z", "2026-12-18T00:00:00.999Z"])(
    "at %s: seven whole days ending at midnight, none empty",
    (at) => {
      const w = lastSevenDays(new Date(at));
      expect(w).toHaveLength(7);
      expect(iso(w[0]?.since)).toBe("2026-12-11T00:00:00.000Z");
      expect(iso(w[6]?.since)).toBe("2026-12-17T00:00:00.000Z");
      expect(iso(w[6]?.until)).toBe("2026-12-18T00:00:00.000Z");
      for (const d of w) expect(d.until.getTime()).toBeGreaterThan(d.since.getTime());
    },
  );

  it("one second later, today's window is one second long and ends at now", () => {
    const w = lastSevenDays(new Date("2026-12-18T00:00:01.000Z"));
    expect(iso(w[0]?.since)).toBe("2026-12-12T00:00:00.000Z");
    expect(iso(w[6]?.since)).toBe("2026-12-18T00:00:00.000Z");
    expect(iso(w[6]?.until)).toBe("2026-12-18T00:00:01.000Z");
  });

  it("the windows follow each other with no gap and no overlap", () => {
    for (const at of ["2026-12-18T00:00:00Z", "2026-12-18T13:45:10Z"]) {
      const w = lastSevenDays(new Date(at));
      for (let i = 1; i < w.length; i += 1)
        expect(w[i]?.since.getTime()).toBe(w[i - 1]?.until.getTime());
    }
  });
});
