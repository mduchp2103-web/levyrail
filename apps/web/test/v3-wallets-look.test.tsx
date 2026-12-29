// Wallets, second pass (web-v3, coordinator 8113982825 item 2): one sentence up front and the rest,
// word for word, behind a closed "How limits are counted"; the editor is a card whose amount
// labels carry no inline display (it drew each field beside its label); every figure cell names
// its column for the phone's list row. Two tenants (rule 16).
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
const ORGS: [string, WalletLimitList][] = [
  ["a", { data: [wallet("a"), wallet("b")], more: false, assets: [USDC] }],
  ["b", { data: [wallet("c")], more: true, assets: [USDC] }],
];
const api = (list: WalletLimitList): WalletsApi => ({
  listWalletLimits: () => Promise.resolve(list),
  setWalletLimit: () => Promise.reject(new Error("not on this page")),
});

describe.each(ORGS)("the wallets page (org %s)", (_org, list) => {
  it("leads with one sentence; the rest is word for word behind a closed summary", async () => {
    render(<WalletLimits api={api(list)} />);
    await screen.findByRole("table");
    expect(document.querySelector(".v3-lead")?.textContent).toBe(
      "What an agent may pay with x402 from each wallet of this workspace.",
    );
    const more = document.querySelector("details.v3-more");
    expect(more?.hasAttribute("open")).toBe(false);
    expect(more?.querySelector("summary")?.textContent).toBe("How limits are counted");
    const inside = more?.textContent ?? "";
    expect(inside).toContain("Payments are made by your own wallet: Levyrail holds no funds.");
    expect(inside).toContain("A limit of 0 means the wallet may pay nothing.");
  });

  it("names every figure's column for the phone, in the header's own words", async () => {
    render(<WalletLimits api={api(list)} />);
    const table = await screen.findByRole("table");
    const heads = [...table.querySelectorAll("thead th")].map((h) => h.textContent).slice(1);
    const row = table.querySelector("tbody tr");
    expect([...(row?.querySelectorAll("td") ?? [])].map((c) => c.dataset.label)).toEqual(heads);
  });

  it("puts the editor in a card and draws each amount label above its field", async () => {
    render(<WalletLimits api={api(list)} />);
    await screen.findByRole("table");
    const form = document.querySelector("form.wallet-editor");
    expect(form?.classList.contains("lr-card")).toBe(true);
    const field = screen.getByLabelText(/^Per payment/);
    expect(field.closest("label")?.getAttribute("style")).toBeNull();
    expect(form?.querySelector("br")).toBeNull();
  });
});
