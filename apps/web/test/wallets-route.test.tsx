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
      totals: { held_today: "250000" },
    });
    const list = await client.request<{ data: unknown[] }>("GET", "/v1/wallets/limits");
    expect(list.data).toHaveLength(1);
  });
});
