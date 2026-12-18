// The verified rate asks for a window in whole seconds (spec §4.18 writes its instants so), so an
// answer that echoes the window at that precision is read, not refused as another window.
// Two tenants (rule 16): each org's reader gets the same whole-second window.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { VerifiedRate } from "../src/VerifiedRate.js";
import type { RateWindow, VerifiedRateApi } from "../src/verified-rate.js";

afterEach(cleanup);

const NOW = new Date("2026-12-16T10:00:00.789Z");
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));

describe("the verified rate window", () => {
  for (const org of ["a", "b"] as const)
    it(`org ${org}: since and until are whole seconds`, async () => {
      const asked: RateWindow[] = [];
      const api: VerifiedRateApi = {
        verifiedRates: (w) => {
          asked.push(w);
          return Promise.resolve({
            window: { since: w.since.toISOString(), until: w.until.toISOString() },
            agents: [],
          });
        },
      };
      render(<VerifiedRate api={api} now={() => NOW} />);
      await settle();
      expect(asked).toHaveLength(1);
      expect(asked[0]?.until.toISOString()).toBe("2026-12-16T10:00:00.000Z");
      expect(asked[0]?.since.toISOString()).toBe("2026-11-16T10:00:00.000Z");
      expect(screen.getByText(/no agents yet/)).toBeTruthy();
    });
});
