import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import { WalletLimits, tokenAmount } from "../src/WalletLimits.js";
import type { WalletAsset, WalletLimit, WalletLimitList, WalletsApi } from "../src/wallets.js";

afterEach(cleanup);

const USDC: WalletAsset = {
  network: "eip155:8453",
  asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  symbol: "USDC",
  decimals: 6,
  testnet: false,
};
const TEST_USDC: WalletAsset = {
  network: "eip155:84532",
  asset: "0x036cbd53842c5426634e7929541ec2318f3dcf7e",
  symbol: "USDC",
  decimals: 6,
  testnet: true,
};
const addr = (c: string) => `0x${c.repeat(40)}`;
const wallet = (over: Partial<WalletLimit>): WalletLimit => ({
  network: USDC.network,
  asset: USDC.asset,
  wallet: addr("a"),
  max_per_payment: "1500000",
  max_per_day: null,
  max_per_month: "0",
  allowed_recipients: null,
  totals: {
    held_today: "250000",
    spent_today: "1",
    held_this_month: "0",
    spent_this_month: "12000000",
  },
  updated_at: "2026-12-08T10:00:00Z",
  version: 1,
  ...over,
});

/** Each org sees its own wallets only: the org comes from the session (hard rule 2). */
const ORGS: Record<"a" | "b", WalletLimitList> = {
  a: {
    data: [
      wallet({}),
      wallet({
        network: TEST_USDC.network,
        asset: TEST_USDC.asset,
        wallet: addr("b"),
        allowed_recipients: [],
      }),
    ],
    more: false,
    assets: [USDC, TEST_USDC],
  },
  b: {
    data: [wallet({ wallet: addr("c"), allowed_recipients: [addr("d"), addr("e")] })],
    more: true,
    assets: [USDC, TEST_USDC],
  },
};
const api = (list: WalletLimitList | Promise<WalletLimitList>): WalletsApi => ({
  listWalletLimits: () => Promise.resolve(list),
  setWalletLimit: () => Promise.reject(new Error("not on this page")),
});

describe("wallet limits page (api-spec §4.14)", () => {
  it("shows each limit exactly in the token's own unit, and no limit as such", async () => {
    render(<WalletLimits api={api(ORGS.a)} />);
    const rows = await screen.findAllByRole("row");
    const first = within(rows[1] as HTMLElement);
    expect(first.getByText(addr("a"))).toBeTruthy();
    expect(first.getByText("USDC on eip155:8453")).toBeTruthy();
    expect(first.getByText("1.5 USDC")).toBeTruthy();
    expect(first.getByText("No limit")).toBeTruthy();
    expect(first.getAllByText("0 USDC")).toHaveLength(2); // the month limit and held this month
    expect(first.getByText("Any")).toBeTruthy();
    expect(first.getByText("0.25 USDC")).toBeTruthy();
    expect(first.getByText("0.000001 USDC")).toBeTruthy();
    expect(first.getByText("12 USDC")).toBeTruthy();
    const second = rows[2]?.textContent ?? "";
    expect(second).toContain("USDC on eip155:84532 (test network: not real money)");
    expect(second).toContain("None: no payment can be made");
    expect(document.body.textContent).not.toContain(addr("c"));
    expect(document.body.textContent).not.toContain("Only the first 100");
  });

  it("another org sees only its own wallets, their recipients, and that more exist", async () => {
    render(<WalletLimits api={api(ORGS.b)} />);
    await screen.findByText(addr("c"));
    expect(screen.getByText(`${addr("d")}, ${addr("e")}`)).toBeTruthy();
    expect(screen.getByText("Only the first 100 wallets are shown.")).toBeTruthy();
    expect(document.body.textContent).not.toContain(addr("a"));
  });

  it("without the token list, amounts are in the smallest unit and say so, never guessed", async () => {
    const older: WalletLimitList = { data: ORGS.a.data, more: ORGS.a.more };
    render(<WalletLimits api={api(older)} />);
    await screen.findByText(/does not list the tokens it accepts/);
    expect(document.body.textContent).toContain("1500000 (smallest unit)");
    expect(document.body.textContent).not.toContain("1.5 USDC");
    expect(document.body.textContent).not.toContain("(test network");
  });

  it("an amount that cannot be read exactly in the token is never guessed", () => {
    expect(tokenAmount("1500000", undefined)).toBe("1500000 (smallest unit)");
    expect(tokenAmount("1500000", USDC)).toBe("1.5 USDC");
    expect(tokenAmount("x", USDC)).toBe("unreadable amount");
    expect(tokenAmount("1", { ...USDC, decimals: 40 })).toBe("1 (smallest unit)");
  });

  it("says when there is no wallet yet, and that payments from it are refused", async () => {
    render(<WalletLimits api={api({ data: [], more: false, assets: [USDC] })} />);
    await screen.findByText(/No wallet has limits yet/);
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("a failed load says so and offers to try again; a 404 says it is not available", async () => {
    let calls = 0;
    const failing: WalletsApi = {
      listWalletLimits: () => {
        calls += 1;
        return calls === 1 ? Promise.reject(new TypeError("net")) : Promise.resolve(ORGS.a);
      },
      setWalletLimit: () => Promise.reject(new Error("unused")),
    };
    render(<WalletLimits api={failing} />);
    (await screen.findByRole("button", { name: "Try again" })).click();
    await screen.findByText(addr("a"));
    cleanup();
    render(
      <WalletLimits
        api={api(Promise.reject(new ApiProblem({ status: 404, code: "not_found" })))}
      />,
    );
    await screen.findByText("Wallet limits are not available on this server yet.");
  });

  it("only the API's own 404 means 'not available'; another 404 can be tried again", async () => {
    render(
      <WalletLimits api={api(Promise.reject(new ApiProblem({ status: 404, code: "unknown" })))} />,
    );
    await screen.findByText("Could not load the wallet limits.", { exact: false });
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("not available");
  });

  it("totals are in their own UTC columns, and held and spent say what they may hide", async () => {
    render(<WalletLimits api={api(ORGS.a)} />);
    const headers = (await screen.findAllByRole("columnheader")).map((h) => h.textContent);
    expect(headers).toEqual([
      "Wallet",
      "Token",
      "Per payment",
      "Per day (UTC)",
      "Per month (UTC)",
      "Recipients",
      "Held today (UTC)",
      "Spent today (UTC)",
      "Held this month (UTC)",
      "Spent this month (UTC)",
    ]);
    const row = screen.getAllByRole("row")[1] as HTMLElement;
    expect(within(row).getByRole("rowheader").textContent).toBe(addr("a"));
    const text = document.body.textContent;
    expect(text).toContain(
      "including payments whose outcome is unknown, which may already have been paid",
    );
    expect(text).toContain(
      "what the agent reported as paid or a person confirmed; Levyrail does not check the chain",
    );
    expect(text).toContain(
      "Limits are set by a person signed in to this dashboard, never by an agent or an API key.",
    );
    expect(text).not.toContain("Only a person signed in here can change a limit");
  });

  it("with no wallet, says a payment from a wallet without limits is refused, and nothing about units", async () => {
    render(<WalletLimits api={api({ data: [], more: false })} />);
    await screen.findByText(
      "No wallet has limits yet. An x402 payment from a wallet without limits is refused.",
    );
    expect(document.body.textContent).not.toContain("smallest unit");
  });

  it("without the token list, says it cannot tell test networks either", async () => {
    render(<WalletLimits api={api({ data: ORGS.a.data, more: false })} />);
    await screen.findByText(
      /nor which tokens are on a test network|cannot say which tokens are on a test network/,
    );
  });

  it("a token the server does not list is shown by address in its smallest unit", async () => {
    const other = "0x" + "9".repeat(40);
    render(
      <WalletLimits api={api({ data: [wallet({ asset: other })], more: false, assets: [USDC] })} />,
    );
    const row = (await screen.findAllByRole("row"))[1]?.textContent ?? "";
    expect(row).toContain(`${other} on eip155:8453`);
    expect(row).toContain("1500000 (smallest unit)");
  });

  it("an amount not in the API's own form is unreadable, never echoed", () => {
    expect(tokenAmount("007", USDC)).toBe("unreadable amount");
    expect(tokenAmount("007", undefined)).toBe("unreadable amount");
    expect(tokenAmount("1".repeat(79), undefined)).toBe("unreadable amount");
    expect(tokenAmount("1", { ...USDC, symbol: "" })).toBe("0.000001");
  });

  it("the page is on the navigation and its route", () => {
    const app = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "src", "App.tsx"),
      "utf8",
    );
    expect(app).toContain("<Link to={WALLETS_PATH}>Wallets</Link>");
    expect(app).toContain("if (path === WALLETS_PATH) return <WalletLimits api={api} />;");
  });
});
