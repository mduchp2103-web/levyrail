import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { VerifiedBadge } from "../src/VerifiedBadge.js";

/**
 * The badge's last check time is written for people, as the rest of the public page (C12 on
 * #1927): "3 Dec 2026, 10:00 UTC", with the exact instant the API sent in `dateTime`.
 */
afterEach(cleanup);

describe("the Verified badge's time", () => {
  it("reads as a UTC date and time, the instant kept in <time dateTime>", () => {
    render(
      <VerifiedBadge
        publicId="pub_t"
        checks={[{ checked_at: "2026-12-01T00:00:02Z" }, { checked_at: "2026-12-03T10:00:00Z" }]}
        copy={() => Promise.resolve()}
      />,
    );
    const badge = screen.getByRole("region", { name: "Verified by Levyrail" });
    expect(badge.textContent).toContain(
      "2 independent checks passed, the last at 3 Dec 2026, 10:00 UTC.",
    );
    expect(badge.querySelector("time")?.getAttribute("datetime")).toBe("2026-12-03T10:00:00Z");
  });
});
