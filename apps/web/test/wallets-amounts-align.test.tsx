// Third first-user walk (24/12): the /wallets amounts sat left in their columns, so "1.5 USDC"
// and "0 USDC" did not line up by their digits. The seven amount columns (three limits, four
// totals) are now aligned to the end, header and cells alike, with figures of one width, as on
// every lr-table (`data-align="end"`). Wallet, Token and Recipients stay at the start. Two orgs.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { WalletLimits } from "../src/WalletLimits.js";
import type { WalletAsset, WalletLimit, WalletLimitList, WalletsApi } from "../src/wallets.js";

afterEach(cleanup);

const USDC: WalletAsset = {
  network: "eip155:8453",
  asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  symbol: "USDC",
  decimals: 6,
  testnet: false,
};
const wallet = (c: string): WalletLimit => ({
  network: USDC.network,
  asset: USDC.asset,
  wallet: `0x${c.repeat(40)}`,
  max_per_payment: "1500000",
  max_per_day: null,
  max_per_month: "0",
  allowed_recipients: null,
  totals: { held_today: "0", spent_today: "1", held_this_month: "0", spent_this_month: "2" },
  updated_at: "2026-12-08T10:00:00Z",
  version: 1,
});
const ORGS: Record<"a" | "b", WalletLimitList> = {
  a: { data: [wallet("a"), wallet("b")], more: false, assets: [USDC] },
  b: { data: [wallet("c")], more: true, assets: [USDC] },
};
const api = (list: WalletLimitList): WalletsApi => ({
  listWalletLimits: () => Promise.resolve(list),
  setWalletLimit: () => Promise.reject(new Error("not on this page")),
});

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/styles.css"),
  "utf8",
).replace(/\/\*[^]*?\*\//g, "");
const rule = (selector: string) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...css.matchAll(new RegExp(`(?:^|\\n|,)\\s*${escaped}\\s*\\{([^}]*)\\}`, "g"))]
    .map((m) => m[1] ?? "")
    .join("\n");
};

const AMOUNTS = [
  "Per payment",
  "Per day",
  "Per month",
  "Held today",
  "Spent today",
  "Held (month)",
  "Spent (month)",
];

describe.each(["a", "b"] as const)("the wallets amounts (org %s)", (org) => {
  it("every amount column is aligned to the end, header and cells; the rest stay at the start", async () => {
    render(<WalletLimits api={api(ORGS[org])} />);
    const table = await screen.findByRole("table");
    const headers = screen.getAllByRole("columnheader");
    headers.forEach((h, i) => {
      const end = AMOUNTS.includes(h.textContent);
      expect(h.getAttribute("data-align")).toBe(end ? "end" : null);
      for (const row of table.querySelectorAll("tbody tr")) {
        expect(row.children[i]?.getAttribute("data-align")).toBe(end ? "end" : null);
      }
    });
  });
});

describe("the end-aligned cells", () => {
  it("align right, keep an amount whole, and use figures of one width", () => {
    const cell = rule('.wallets-table [data-align="end"]');
    expect(cell).toMatch(/text-align:\s*right/);
    expect(cell).toMatch(/white-space:\s*nowrap/);
    expect(cell).toMatch(/font-variant-numeric:\s*tabular-nums/);
  });
});
