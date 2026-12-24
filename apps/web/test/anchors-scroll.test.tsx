import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AnchorsPage } from "../src/Anchors.js";
import { createApiClient } from "../src/api.js";

/**
 * ADR-035 §6.2: a receipt's page links its period to `/anchors#<period>`. The rows come after the
 * load, so the page scrolls to that day itself once they are in.
 */
afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

const HEX = "a".repeat(64);
const base = {
  chain: "eip155:8453",
  status: "anchored",
  tx: `0x${"ab".repeat(32)}`,
  block: "123",
  block_time: "2026-12-17T00:20:11.000Z",
};
const entry = (period: string) => ({
  schema: "levyrail.receipt_anchor.v1",
  receipt_version: 2,
  kid: "lr-202612-1a2b3c4d",
  period,
  tree_size: 64,
  leaf_index: 17,
  salt: HEX,
  path: [HEX],
  root: HEX,
  chains: [base],
});

describe("/anchors#<period>", () => {
  it("scrolls to that day once the rows are in", async () => {
    const seen: string[] = [];
    // jsdom has no scrollIntoView: this test gives the rows one that records the row.
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value(this: HTMLElement) {
        seen.push(this.id);
      },
    });
    window.history.replaceState(null, "", "/anchors#2026-12-16");
    const day = (period: string) => ({ ...entry(period), chains: [base] });
    const periods = ["2026-12-17", "2026-12-16"].map((p) => {
      const { period, tree_size, root, chains } = day(p);
      return { period, tree_size, root, chains };
    });
    const client = createApiClient(
      () =>
        Promise.resolve(
          new Response(JSON.stringify({ periods }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        ),
      () => "",
    );
    render(<AnchorsPage client={client} />);
    await waitFor(() => {
      expect(seen).toEqual(["2026-12-16"]);
    });
    Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  });

  it.each(["#%E0", "#%", "#2026-12-16%20", "#lr-skip"])(
    "a fragment that is not a day (%s): the rows stay, nothing scrolls",
    async (hash) => {
      const seen: string[] = [];
      Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
        configurable: true,
        value(this: HTMLElement) {
          seen.push(this.id);
        },
      });
      window.history.replaceState(null, "", `/anchors${hash}`);
      const { period, tree_size, root, chains } = entry("2026-12-16");
      const client = createApiClient(
        () =>
          Promise.resolve(
            new Response(JSON.stringify({ periods: [{ period, tree_size, root, chains }] }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
          ),
        () => "",
      );
      render(<AnchorsPage client={client} />);
      expect(await screen.findByRole("table", { name: "Roots by day" })).toBeTruthy();
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.getByRole("table", { name: "Roots by day" })).toBeTruthy();
      expect(seen).toEqual([]);
      Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    },
  );
});
