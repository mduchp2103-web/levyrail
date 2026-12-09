import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import { checkForm } from "../src/WalletEditor.js";
import { WalletLimits } from "../src/WalletLimits.js";
import type { WalletAsset, WalletLimit, WalletsApi } from "../src/wallets.js";

afterEach(cleanup);

// Test fixtures, not product data: the asset registry is the only source of real tokens.
const TOKEN: WalletAsset = {
  network: "eip155:84532",
  asset: `0x${"7".repeat(40)}`,
  symbol: "TUSD",
  decimals: 6,
  testnet: true,
};
const addr = (c: string) => `0x${c.repeat(40)}`;
const saved = (wallet: string): WalletLimit => ({
  network: TOKEN.network,
  asset: TOKEN.asset,
  wallet,
  max_per_payment: "1000000",
  max_per_day: null,
  max_per_month: null,
  allowed_recipients: null,
  totals: { held_today: "0", spent_today: "0", held_this_month: "0", spent_this_month: "0" },
  updated_at: "2026-12-08T10:00:00Z",
  version: 1,
});
function fake(data: WalletLimit[], more: boolean): { api: WalletsApi; puts: unknown[] } {
  const puts: unknown[] = [];
  return {
    puts,
    api: {
      listWalletLimits: () => Promise.resolve({ data, more, assets: [TOKEN] }),
      setWalletLimit: (b) => {
        puts.push(b);
        return Promise.reject(new Error("not in this test"));
      },
    },
  };
}
const editor = () => screen.findByRole("group", { name: "Set a wallet's limits" });
const type = (scope: HTMLElement, label: string, value: string) => {
  fireEvent.change(within(scope).getByLabelText(label), { target: { value } });
};

describe("the wallet form's own refusals mark their field (review nits of #972)", () => {
  it("a new wallet that already has limits marks and focuses the address", async () => {
    const { api, puts } = fake([saved(addr("a"))], false);
    render(<WalletLimits api={api} />);
    const scope = await editor();
    type(scope, "Wallet address", addr("a"));
    type(scope, "Per payment, in TUSD", "2");
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    const reason = await within(scope).findByRole("alert");
    expect(reason.textContent).toMatch(/already has limits/);
    const wallet = within(scope).getByLabelText("Wallet address");
    expect(wallet.getAttribute("aria-invalid")).toBe("true");
    expect(wallet.getAttribute("aria-describedby")).toBe(reason.id);
    expect(document.activeElement).toBe(wallet);
    expect(puts).toEqual([]);
  });

  it("a new wallet when more exist than are listed: a create refused as taken takes the focus and keeps the draft", async () => {
    const puts: unknown[] = [];
    const api: WalletsApi = {
      listWalletLimits: () =>
        Promise.resolve({ data: [saved(addr("b"))], more: true, assets: [TOKEN] }),
      setWalletLimit: (b) => {
        puts.push(b);
        return Promise.reject(new ApiProblem({ status: 409, code: "version_conflict" }));
      },
    };
    render(<WalletLimits api={api} />);
    const scope = await editor();
    type(scope, "Wallet address", addr("c"));
    type(scope, "Per payment, in TUSD", "2");
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    const reason = await screen.findByText(
      "This wallet already has limits that are not shown here; nothing was changed.",
    );
    expect(reason.getAttribute("role")).toBe("alert");
    expect(document.activeElement).toBe(reason);
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({ wallet: addr("c"), if_version: null });
    expect(within(scope).getByLabelText<HTMLInputElement>("Wallet address").value).toBe(addr("c"));
    expect(within(scope).getByLabelText<HTMLInputElement>("Per payment, in TUSD").value).toBe("2");
  });

  it("the field is already marked invalid when it takes focus", async () => {
    const { api } = fake([], false);
    render(<WalletLimits api={api} />);
    const scope = await editor();
    type(scope, "Wallet address", "0x12");
    const wallet = within(scope).getByLabelText("Wallet address");
    let invalidAtFocus: string | null = null;
    wallet.addEventListener("focus", () => {
      invalidAtFocus = wallet.getAttribute("aria-invalid");
    });
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    await within(scope).findByRole("alert");
    expect(invalidAtFocus).toBe("true");
  });
});

describe("checkForm names the recipient list for each of its reasons", () => {
  const base = {
    token: `${TOKEN.network} ${TOKEN.asset}`,
    wallet: addr("a"),
    perPayment: "",
    perDay: "",
    perMonth: "",
    recipients: "only" as const,
  };
  it("a recipient listed twice", () => {
    const r = checkForm({ ...base, recipientList: `${addr("b")}\n${addr("B")}` }, [TOKEN]);
    expect(r).toMatchObject({ field: "recipientList" });
    expect("error" in r && r.error).toMatch(/listed twice/);
  });
  it("more than 100 recipients", () => {
    const many = Array.from({ length: 101 }, (_, i) => `0x${i.toString(16).padStart(40, "0")}`);
    expect(checkForm({ ...base, recipientList: many.join("\n") }, [TOKEN])).toMatchObject({
      field: "recipientList",
      error: "At most 100 recipients.",
    });
  });
});
