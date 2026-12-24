import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { anchorPeriods } from "../src/anchor-lines.js";
import { AnchorNote } from "../src/AnchorNote.js";
import { AnchorsPage } from "../src/Anchors.js";
import { createApiClient } from "../src/api.js";

/**
 * ADR-035 §6.2: "A receipt's page links its period to `/anchors#<period>`", only while `/anchors`
 * is mounted (its build flag), and the page scrolls to that day once its rows are in.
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

describe("anchorPeriods", () => {
  it("the days, oldest first, each once", () => {
    expect(anchorPeriods([entry("2026-12-17"), entry("2026-12-16"), entry("2026-12-17")])).toEqual([
      "2026-12-16",
      "2026-12-17",
    ]);
  });

  it.each([
    ["absent", undefined],
    ["not anchored yet", []],
    ["an entry that gives no line", [{ ...entry("2026-12-16"), schema: "x" }]],
    ["a period that is no date", [entry("2026-13-01")]],
  ])("%s: no day", (_, anchors) => {
    expect(anchorPeriods(anchors)).toEqual([]);
  });
});

describe("AnchorNote: the link to the day's root", () => {
  it("with /anchors mounted: one link per day, to /anchors#<period>", () => {
    render(<AnchorNote anchors={[entry("2026-12-16")]} rootsLink />);
    const link = screen.getByRole("link", { name: "2026-12-16" });
    expect(link.getAttribute("href")).toBe("/anchors#2026-12-16");
    expect(link.parentElement?.parentElement?.textContent).toBe("The day's root: 2026-12-16");
  });

  it("two days: both, in one line", () => {
    render(<AnchorNote anchors={[entry("2026-12-17"), entry("2026-12-16")]} rootsLink />);
    expect(screen.getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual([
      "/anchors#2026-12-16",
      "/anchors#2026-12-17",
    ]);
    expect(screen.getByText("The days' roots:", { exact: false })).toBeTruthy();
  });

  it("without /anchors (the flag off): the lines, and no link", () => {
    render(<AnchorNote anchors={[entry("2026-12-16")]} rootsLink={false} />);
    expect(screen.getByText("Anchored on Base on 2026-12-17 (UTC)")).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("the flag's default is off", () => {
    render(<AnchorNote anchors={[entry("2026-12-16")]} />);
    expect(screen.queryByRole("link")).toBeNull();
  });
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
});
