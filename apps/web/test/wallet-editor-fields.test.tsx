import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { checkForm, type WalletForm } from "../src/WalletEditor.js";
import { WalletLimits } from "../src/WalletLimits.js";
import type { WalletAsset, WalletsApi } from "../src/wallets.js";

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

function fake(): { api: WalletsApi; puts: unknown[] } {
  const puts: unknown[] = [];
  return {
    puts,
    api: {
      listWalletLimits: () => Promise.resolve({ data: [], more: false, assets: [TOKEN] }),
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
const save = (scope: HTMLElement) => {
  fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
};
const form = (over: Partial<WalletForm>): WalletForm => ({
  token: `${TOKEN.network} ${TOKEN.asset}`,
  wallet: addr("a"),
  perPayment: "",
  perDay: "",
  perMonth: "",
  recipients: "any",
  recipientList: "",
  ...over,
});

describe("a reason the wallet form cannot be sent names its field", () => {
  it.each([
    [{ token: "" }, "token"],
    [{ wallet: "0x1" }, "wallet"],
    [{ perPayment: "1,5" }, "perPayment"],
    [{ perDay: "x" }, "perDay"],
    [{ perMonth: "-1" }, "perMonth"],
    [{ recipients: "only", recipientList: "nope" }, "recipientList"],
    [{}, "confirmOpen"],
  ] as const)("%j → %s", (over, field) => {
    expect(checkForm(form(over), [TOKEN])).toMatchObject({ field });
  });
});

describe("the field at fault on /wallets", () => {
  it("is marked invalid, tied to the reason and focused; the others are not marked", async () => {
    const { api, puts } = fake();
    render(<WalletLimits api={api} />);
    const scope = await editor();
    type(scope, "Wallet address", addr("a"));
    type(scope, "Per day (UTC), in TUSD", "1.0000001");
    save(scope);
    const reason = await within(scope).findByRole("alert");
    const day = within(scope).getByLabelText("Per day (UTC), in TUSD");
    expect(day.getAttribute("aria-invalid")).toBe("true");
    expect(day.getAttribute("aria-describedby")).toBe(reason.id);
    expect(document.activeElement).toBe(day);
    const wallet = within(scope).getByLabelText("Wallet address");
    expect(wallet.getAttribute("aria-invalid")).toBe("false");
    expect(wallet.getAttribute("aria-describedby")).toBeNull();
    expect(puts).toEqual([]);
  });

  it("a wallet address that is not one marks the address field", async () => {
    render(<WalletLimits api={fake().api} />);
    const scope = await editor();
    type(scope, "Wallet address", "0x12");
    save(scope);
    await within(scope).findByRole("alert");
    const wallet = within(scope).getByLabelText("Wallet address");
    expect(wallet.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(wallet);
  });

  it("an open wallet that is not confirmed moves focus to the confirmation", async () => {
    render(<WalletLimits api={fake().api} />);
    const scope = await editor();
    type(scope, "Wallet address", addr("a"));
    save(scope);
    await within(scope).findByRole("alert");
    expect(document.activeElement).toBe(within(scope).getByLabelText("No limit of any kind"));
  });

  it("the mark goes when the field is changed", async () => {
    render(<WalletLimits api={fake().api} />);
    const scope = await editor();
    type(scope, "Wallet address", "0x12");
    save(scope);
    await within(scope).findByRole("alert");
    type(scope, "Wallet address", addr("a"));
    expect(within(scope).getByLabelText("Wallet address").getAttribute("aria-invalid")).toBe(
      "false",
    );
    expect(within(scope).queryByRole("alert")).toBeNull();
  });
});
