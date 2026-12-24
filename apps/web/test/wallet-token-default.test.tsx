// Walk 5, finding 7: a new wallet's limit form starts on the token the workspace's wallets already
// use, not on the first of the list (a real-money network). Two workspaces, each with its own
// wallets: neither form starts on the other's token. With no wallet yet, the first of the list.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { WalletEditor } from "../src/WalletEditor.js";
import type { WalletAsset, WalletLimit, WalletsApi } from "../src/wallets.js";

afterEach(cleanup);

// Test fixtures, not product data. The real-money token is listed first, as on the live list.
const MAINNET: WalletAsset = {
  network: "eip155:8453",
  asset: `0x${"8".repeat(40)}`,
  symbol: "MUSD",
  decimals: 6,
  testnet: false,
};
const TESTNET: WalletAsset = {
  network: "eip155:84532",
  asset: `0x${"7".repeat(40)}`,
  symbol: "TUSD",
  decimals: 6,
  testnet: true,
};
const ASSETS = [MAINNET, TESTNET];
const token = (a: WalletAsset) => `${a.network} ${a.asset.toLowerCase()}`;
const wallet = (a: WalletAsset, c: string): WalletLimit => ({
  network: a.network,
  asset: a.asset,
  wallet: `0x${c.repeat(40)}`,
  max_per_payment: "1000000",
  max_per_day: null,
  max_per_month: null,
  allowed_recipients: null,
  totals: { held_today: "0", spent_today: "0", held_this_month: "0", spent_this_month: "0" },
  updated_at: "2026-12-08T10:00:00Z",
  version: 1,
});
const api = {} as WalletsApi; // nothing is saved here

function show(wallets: readonly WalletLimit[]) {
  render(
    <WalletEditor
      api={api}
      wallets={wallets}
      assets={ASSETS}
      more={false}
      onEdit={() => undefined}
      onDone={() => undefined}
    />,
  );
  return screen.getByLabelText<HTMLSelectElement>(/^Token/).value;
}

describe("a new wallet's token", () => {
  it.each([
    ["workspace A, a test-network wallet", [wallet(TESTNET, "a")], TESTNET],
    ["workspace B, a real-money wallet", [wallet(MAINNET, "b")], MAINNET],
  ])("%s: starts on that wallet's token", (_, wallets, expected) => {
    expect(show(wallets)).toBe(token(expected));
  });

  it("with no wallet yet, starts on the first token of the list", () => {
    expect(show([])).toBe(token(MAINNET));
  });
});
