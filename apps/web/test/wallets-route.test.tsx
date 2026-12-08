import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { FAKE_NOTICE, createFakeClient } from "../src/dev/fake-client.js";
import { Root } from "../src/Root.js";

afterEach(cleanup);

describe("the Wallets route", () => {
  it("is reached by the menu and shows the fake's wallet in its token", async () => {
    window.history.replaceState(null, "", "/");
    render(
      <Root
        client={createFakeClient()}
        notice={FAKE_NOTICE}
        humanCheck={() => Promise.reject(new Error("unused"))}
      />,
    );
    fireEvent.click(await screen.findByRole("link", { name: "Wallets" }));
    await screen.findByRole("heading", { level: 1, name: "Wallet limits" });
    expect(window.location.pathname).toBe("/wallets");
    await screen.findByText(`0x${"d".repeat(40)}`);
    expect(screen.getByText("1 USDC")).toBeTruthy();
    expect(document.body.textContent).toContain("(test network: not real money)");
  });

  it("the fake keeps a saved wallet, lower-cased, with its earlier totals", async () => {
    const client = createFakeClient();
    const wallet = `0x${"D".repeat(40)}`;
    const asset = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";
    const saved = await client.request("PUT", "/v1/wallets/limits", {
      network: "eip155:84532",
      asset,
      wallet,
      max_per_payment: "0",
      max_per_day: null,
      max_per_month: null,
      allowed_recipients: [`0x${"A".repeat(40)}`],
    });
    expect(saved).toMatchObject({
      wallet: wallet.toLowerCase(),
      allowed_recipients: [`0x${"a".repeat(40)}`],
      totals: { held_today: "250000", held_this_month: "250000" },
    });
    type List = { data: { wallet: string; max_per_payment: string | null; totals: object }[] };
    let list = await client.request<List>("GET", "/v1/wallets/limits");
    expect(list.data).toHaveLength(1);
    expect(list.data[0]?.max_per_payment).toBe("0");
    // A new wallet, its token spelled in capitals: listed in order, with zero totals of its own.
    await client.request("PUT", "/v1/wallets/limits", {
      network: "eip155:84532",
      asset: asset.toUpperCase().replace("0X", "0x"),
      wallet: `0x${"1".repeat(40)}`,
      max_per_payment: null,
      max_per_day: null,
      max_per_month: null,
      allowed_recipients: null,
    });
    list = await client.request<List>("GET", "/v1/wallets/limits");
    expect(list.data.map((w) => w.wallet)).toEqual([`0x${"1".repeat(40)}`, wallet.toLowerCase()]);
    expect(list.data[0]?.totals).toEqual({
      held_today: "0",
      spent_today: "0",
      held_this_month: "0",
      spent_this_month: "0",
    });
    // An answer changed by its reader does not change the fake.
    (list.data[0]?.totals as { held_today: string }).held_today = "9";
    list = await client.request<List>("GET", "/v1/wallets/limits");
    expect(list.data[0]?.totals).toMatchObject({ held_today: "0" });
  });
});
