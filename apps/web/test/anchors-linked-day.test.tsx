import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AnchorNote } from "../src/AnchorNote.js";
import { AnchorsPage } from "../src/Anchors.js";
import { createApiClient } from "../src/api.js";

/**
 * C12's review of #2065: the day a receipt linked to is marked on /anchors (S1); the receipt's
 * date link is a 44px target (S2); the dashboard's logo splash never covers /anchors (S3).
 */
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  window.history.replaceState(null, "", "/");
});

const css = (file: string) =>
  readFileSync(join(import.meta.dirname, "..", "src", file), "utf8").replace(
    /\/\*[\s\S]*?\*\//g,
    "",
  );
const HEX = "a".repeat(64);
const chain = {
  chain: "eip155:8453",
  status: "anchored",
  tx: `0x${"ab".repeat(32)}`,
  block: "1",
  block_time: "2026-12-17T00:20:11.000Z",
};
const day = (period: string) => ({ period, tree_size: 64, root: HEX, chains: [chain] });

function openAnchors(hash: string) {
  // jsdom has no scrollIntoView, which the page calls for a linked day.
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: () => undefined,
  });
  window.history.replaceState(null, "", `/anchors${hash}`);
  const client = createApiClient(
    () =>
      Promise.resolve(
        new Response(JSON.stringify({ periods: [day("2026-12-17"), day("2026-12-16")] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    () => "",
  );
  render(<AnchorsPage client={client} />);
}

describe("S1: the linked day is marked", () => {
  it("/anchors#<day> gives exactly that day aria-current", async () => {
    openAnchors("#2026-12-16");
    await screen.findByRole("table", { name: "Roots by day" });
    const marked = document.querySelectorAll('[aria-current="true"]');
    expect([...marked].map((e) => e.id)).toEqual(["2026-12-16"]);
  });

  it("no day in the fragment: nothing is marked", async () => {
    openAnchors("");
    await screen.findByRole("table", { name: "Roots by day" });
    expect(document.querySelectorAll("[aria-current]")).toHaveLength(0);
  });

  it("the marked day's row has a surface and a 3px bar on the inline start", () => {
    expect(css("anchors.css")).toMatch(
      /tr:has\(> td > \[aria-current="true"\]\)\s*\{[^}]*background:\s*var\(--lr-color-surface\);[^}]*box-shadow:\s*inset 3px 0 0 var\(--lr-color-focus\);/,
    );
  });
});

describe("S2: the receipt's day link is a 44px target", () => {
  it("has its class, and the class is 44px tall", () => {
    const entry = {
      schema: "levyrail.receipt_anchor.v1",
      receipt_version: 2,
      kid: "lr-202612-1a2b3c4d",
      period: "2026-12-16",
      tree_size: 64,
      leaf_index: 17,
      salt: HEX,
      path: [HEX],
      root: HEX,
      chains: [chain],
    };
    render(<AnchorNote anchors={[entry]} rootsLink />);
    expect(screen.getByRole("link", { name: "2026-12-16" }).className).toBe("anchor-note-day");
    expect(css("anchor-note.css")).toMatch(
      /\.anchor-note-day\s*\{[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;[^}]*min-block-size:\s*44px;/,
    );
  });
});

describe("S3: no splash over /anchors", () => {
  it("public/splash.js turns the splash off on /anchors, as on /numbers", () => {
    const script = readFileSync(join(import.meta.dirname, "..", "public", "splash.js"), "utf8");
    const classes = new Set<string>();
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const run = new Function("document", "sessionStorage", "location", script) as (
      d: unknown,
      s: unknown,
      l: unknown,
    ) => void;
    run(
      { documentElement: { classList: { add: (c: string) => classes.add(c) } } },
      { getItem: () => null, setItem: () => undefined },
      { pathname: "/anchors" },
    );
    expect(classes.has("no-splash")).toBe(true);
  });
});
