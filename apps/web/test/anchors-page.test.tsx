import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createApiClient } from "../src/api.js";
import { ANCHORS_LINE, AnchorsPage } from "../src/Anchors.js";
import { readDay } from "../src/public-anchors.js";

/**
 * `/anchors` (ADR-035 §6.2): the public roots, one row per UTC day. Public: no credential, no
 * tenant data. Every state has its fixed words; Basescan only for an anchored Base transaction.
 */
afterEach(cleanup);

const TX = `0x${"ab".repeat(32)}`;
const ROOT = "c0ffee".padEnd(64, "0");
const anchored = {
  chain: "eip155:8453",
  status: "anchored",
  tx: TX,
  block: "123456",
  block_time: "2026-12-23T00:20:11.000Z",
};
const day = (over: Record<string, unknown> = {}) => ({
  period: "2026-12-23",
  tree_size: 64,
  root: ROOT,
  chains: [anchored],
  timestamp: {
    status: "stamped",
    gen_time: "2026-12-23T00:16:31.000Z",
    tsa: "CN=Example TSA 01, O=Example, C=EU",
    token_sha256: "d".repeat(64),
  },
  ...over,
});

function open(body: unknown, copied: string[] = []) {
  const calls: { url: string; headers: unknown }[] = [];
  const client = createApiClient(
    (url, init) => {
      calls.push({
        url: url instanceof Request ? url.url : url.toString(),
        headers: init?.headers,
      });
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    },
    () => "",
  );
  render(
    <AnchorsPage
      client={client}
      copy={(t) => {
        copied.push(t);
        return Promise.resolve();
      }}
    />,
  );
  return calls;
}
const table = () => screen.findByRole("table", { name: "Roots by day" });

describe("/anchors, the public roots", () => {
  it("asks only the public route, with no credential, and shows the fixed line", async () => {
    const calls = open({ periods: [day()] });
    await table();
    expect(calls.map((c) => c.url)).toEqual(["/public/anchors?limit=30"]);
    expect(calls[0]?.headers).toEqual({ Accept: "application/json" });
    expect(screen.getByText(ANCHORS_LINE)).toBeTruthy();
  });

  it("a stamped, anchored day: its words, Basescan, the shortened root and both files", async () => {
    open({ periods: [day()] });
    const row = within(await table()).getByRole("row", { name: /2026-12-23/ });
    expect(within(row).getByText("2026-12-23", { selector: "strong" }).id).toBe("2026-12-23");
    expect(row.textContent).toContain("Anchored on Base on 2026-12-23 (UTC)");
    const scan = within(row).getByRole("link", { name: "View on Basescan" });
    expect(scan.getAttribute("href")).toBe(`https://basescan.org/tx/${TX}`);
    expect(scan.className).toBe("anchors-scan");
    expect(within(row).getByText(`${ROOT.slice(0, 12)}…`).title).toBe(ROOT);
    expect(row.textContent).toContain("Up to 64");
    expect(row.textContent).toContain(
      "Dated by CN=Example TSA 01, O=Example, C=EU at 23 Dec 2026, 00:16 UTC",
    );
    expect(within(row).getByRole("link", { name: ".root" }).getAttribute("href")).toBe(
      "/public/anchors/2026-12-23.root",
    );
    expect(within(row).getByRole("link", { name: ".tst" }).getAttribute("href")).toBe(
      "/public/anchors/2026-12-23.tst",
    );
  });

  it.each([
    [{ status: "pending", gen_time: null, tsa: null, token_sha256: null }, "Not dated yet"],
    [
      { status: "failed", gen_time: null, tsa: null, token_sha256: null },
      "Dating failed; held for review",
    ],
  ])("timestamp %o reads %s, with no .tst link", async (timestamp, words) => {
    open({ periods: [day({ timestamp })] });
    const row = within(await table()).getByRole("row", { name: /2026-12-23/ });
    expect(row.textContent).toContain(words);
    expect(within(row).queryByRole("link", { name: ".tst" })).toBeNull();
    expect(within(row).getByRole("link", { name: ".root" })).toBeTruthy();
  });

  it("no timestamp key: 'No timestamp for this day'", async () => {
    const noStamp: Record<string, unknown> = day();
    delete noStamp["timestamp"];
    open({ periods: [noStamp] });
    expect((await table()).textContent).toContain("No timestamp for this day");
  });

  it.each([
    [
      { chain: "eip155:8453", status: "pending", tx: null, block: null, block_time: null },
      "Anchoring on Base: in progress",
    ],
    [
      { chain: "eip155:8453", status: "unknown", tx: null, block: null, block_time: null },
      "Anchoring on Base: held for review",
    ],
  ])("chain %o reads its words, with no Basescan link", async (chain, words) => {
    open({ periods: [day({ chains: [chain] })] });
    const t = await table();
    expect(t.textContent).toContain(words);
    expect(within(t).queryByRole("link", { name: "View on Basescan" })).toBeNull();
  });

  it("Base Sepolia links to its own explorer and is named a test network", async () => {
    open({ periods: [day({ chains: [{ ...anchored, chain: "eip155:84532" }] })] });
    const t = await table();
    expect(t.textContent).toContain("Base Sepolia (test network)");
    expect(within(t).getByRole("link", { name: "View on Basescan" }).getAttribute("href")).toBe(
      `https://sepolia.basescan.org/tx/${TX}`,
    );
  });

  it("Solana is shown in words but gets no explorer link", async () => {
    const sol = {
      chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      status: "anchored",
      tx: "5".repeat(88),
      block: "999",
      block_time: "2026-12-23T00:21:00.000Z",
    };
    open({ periods: [day({ chains: [anchored, sol] })] });
    const t = await table();
    expect(t.textContent).toContain("Anchored on Solana on 2026-12-23 (UTC)");
    expect(within(t).getAllByRole("link", { name: "View on Basescan" })).toHaveLength(1);
  });

  it("Copy puts the whole root on the clipboard", async () => {
    const copied: string[] = [];
    open({ periods: [day()] }, copied);
    await table();
    fireEvent.click(screen.getByRole("button", { name: "Copy the root of 2026-12-23" }));
    await screen.findByText("Copied.", { exact: false });
    expect(copied).toEqual([ROOT]);
  });

  it("stacks on a phone (the shared table), with the date of an anchored chain kept whole", async () => {
    open({ periods: [day()] });
    const t = await table();
    expect(t.classList.contains("lr-table--stack")).toBe(true);
    const date = within(t).getByText("2026-12-23", { selector: "time" });
    expect(date.getAttribute("datetime")).toBe("2026-12-23");
    expect(date.className).toBe("anchors-nowrap");
  });

  it("one chain is one line, with no list; several are a list", async () => {
    open({ periods: [day()] });
    expect(within(await table()).queryByRole("list")).toBeNull();
    cleanup();
    const sol = {
      chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      status: "pending",
      tx: null,
      block: null,
      block_time: null,
    };
    open({ periods: [day({ chains: [anchored, sol] })] });
    expect(within(await table()).getAllByRole("listitem")).toHaveLength(2);
  });

  it("Copy is the shared button with its icon; the file links have their own class", async () => {
    open({ periods: [day()] });
    const copyButton = await screen.findByRole("button", {
      name: "Copy the root of 2026-12-23",
    });
    expect(copyButton.classList.contains("lr-btn")).toBe(true);
    expect(copyButton.querySelector("svg")).not.toBeNull();
    const files = screen.getByRole("link", { name: ".root" }).parentElement;
    expect(files?.className).toBe("anchors-files");
    expect(screen.getByText(ANCHORS_LINE).className).toBe("anchors-intro");
  });

  it("no day yet: says so, with no table", async () => {
    open({ periods: [] });
    expect(await screen.findByText("No root has been made yet.")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it.each([
    ["a day out of order", { periods: [day({ period: "2026-12-22" }), day()] }],
    ["a repeated day", { periods: [day(), day()] }],
    ["no list", { days: [day()] }],
    ["a bad root", { periods: [day({ root: "XYZ" })] }],
    [
      "more than 100 days",
      {
        periods: Array.from({ length: 101 }, (_, i) =>
          day({ period: new Date(Date.UTC(2026, 11, 23 - i)).toISOString().slice(0, 10) }),
        ),
      },
    ],
    ["a key beside the list", { periods: [day()], next: "x" }],
  ])("%s: could not be read, nothing guessed", async (_, body) => {
    open(body);
    expect(await screen.findByText("Could not load the roots.")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });
});

describe("readDay", () => {
  it.each([
    ["a tree size that is not a power of two", { tree_size: 48 }],
    ["a period that is no date", { period: "2026-13-40" }],
    [
      "a stamped timestamp without its authority",
      {
        timestamp: {
          status: "stamped",
          gen_time: "2026-12-23T00:16:31.000Z",
          tsa: null,
          token_sha256: "d".repeat(64),
        },
      },
    ],
    [
      "a pending timestamp that names an authority",
      {
        timestamp: { status: "pending", gen_time: null, tsa: "CN=X", token_sha256: null },
      },
    ],
    ["an anchored chain without its transaction", { chains: [{ ...anchored, tx: null }] }],
    ["two entries for one chain", { chains: [anchored, anchored] }],
    ["an unknown chain", { chains: [{ ...anchored, chain: "eip155:1" }] }],
    ["a tree below the 16-leaf minimum", { tree_size: 8 }],
    ["a tree above 2^20", { tree_size: 2 ** 21 }],
    ["a date that does not exist", { period: "2026-02-30" }],
    ["a key the contract does not have", { leaves: [] }],
    [
      "chains out of order",
      {
        chains: [
          {
            chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
            status: "pending",
            tx: null,
            block: null,
            block_time: null,
          },
          anchored,
        ],
      },
    ],
    [
      "a test network beside a mainnet",
      { chains: [anchored, { ...anchored, chain: "eip155:84532" }] },
    ],
    [
      "an authority outside printable ASCII",
      {
        timestamp: {
          status: "stamped",
          gen_time: "2026-12-23T00:16:31.000Z",
          tsa: "CN=Zeit\u00e9",
          token_sha256: "d".repeat(64),
        },
      },
    ],
    [
      "a timestamp with a key too many",
      {
        timestamp: { status: "pending", gen_time: null, tsa: null, token_sha256: null, note: "x" },
      },
    ],
  ])("refuses %s", (_, over) => {
    expect(readDay(day(over))).toBeNull();
  });

  it("reads a good day", () => {
    expect(readDay(day())?.treeSize).toBe(64);
  });
});
