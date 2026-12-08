import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import { type WalletForm, toRequest } from "../src/WalletEditor.js";
import { WalletLimits } from "../src/WalletLimits.js";
import type {
  SetWalletLimit,
  WalletAsset,
  WalletLimit,
  WalletLimitList,
  WalletsApi,
} from "../src/wallets.js";

afterEach(cleanup);

// Test fixtures, not product data: the asset registry is the only source of real tokens.
const TOKEN: WalletAsset = {
  network: "eip155:84532",
  asset: `0x${"7".repeat(40)}`,
  symbol: "TUSD",
  decimals: 6,
  testnet: true,
};
const COIN: WalletAsset = {
  network: "eip155:8453",
  asset: `0x${"8".repeat(40)}`,
  symbol: "WHOLE",
  decimals: 0,
  testnet: false,
};
const addr = (c: string) => `0x${c.repeat(40)}`;
const NO_TOTALS = {
  held_today: "0",
  spent_today: "0",
  held_this_month: "0",
  spent_this_month: "0",
};
const row = (wallet: string, over: Partial<WalletLimit> = {}): WalletLimit => ({
  network: TOKEN.network,
  asset: TOKEN.asset,
  wallet,
  max_per_payment: "1500000",
  max_per_day: null,
  max_per_month: "0",
  allowed_recipients: null,
  totals: NO_TOTALS,
  updated_at: "2026-12-08T10:00:00Z",
  ...over,
});

/** One org's server: the org comes from the session, so each fake holds one org's wallets. */
function fake(wallets: WalletLimit[], put?: (b: SetWalletLimit) => Promise<WalletLimit>) {
  let data = structuredClone(wallets);
  const puts: SetWalletLimit[] = [];
  let gets = 0;
  const api: WalletsApi = {
    listWalletLimits: () => {
      gets += 1;
      return Promise.resolve({ data: structuredClone(data), more: false, assets: [TOKEN, COIN] });
    },
    setWalletLimit: (b) => {
      puts.push(structuredClone(b));
      if (put !== undefined) return put(b);
      const saved = row(b.wallet.toLowerCase(), { ...b, wallet: b.wallet.toLowerCase() });
      data = [...data.filter((w) => w.wallet !== saved.wallet), saved];
      return Promise.resolve(saved);
    },
  };
  return { api, puts, gets: () => gets };
}

const form = (over: Partial<WalletForm> = {}): WalletForm => ({
  token: `${TOKEN.network} ${TOKEN.asset}`,
  wallet: addr("a"),
  perPayment: "",
  perDay: "",
  perMonth: "",
  recipients: "any",
  recipientList: "",
  ...over,
});
const editor = () => screen.findByRole("group", { name: "Set a wallet's limits" });
const type = (scope: HTMLElement, label: string, value: string) => {
  fireEvent.change(within(scope).getByLabelText(label), { target: { value } });
};

describe("the request a wallet form makes (api-spec §4.14 PUT)", () => {
  it("turns the amounts into exact atomic strings, an empty one into no limit", () => {
    expect(toRequest(form({ perPayment: "1.5", perMonth: "0" }), [TOKEN])).toEqual({
      body: {
        network: TOKEN.network,
        asset: TOKEN.asset,
        wallet: addr("a"),
        max_per_payment: "1500000",
        max_per_day: null,
        max_per_month: "0",
        allowed_recipients: null,
      },
    });
    const whole = toRequest(form({ token: `${COIN.network} ${COIN.asset}`, perDay: "3" }), [COIN]);
    expect(whole).toMatchObject({ body: { max_per_day: "3" } });
  });

  it("refuses what the API would refuse, with a reason", () => {
    const err = (f: Partial<WalletForm>) => {
      const r = toRequest(form(f), [TOKEN, COIN]);
      return "error" in r ? r.error : null;
    };
    expect(err({ token: "" })).toBe("Choose a token.");
    expect(err({ wallet: "0x123" })).toMatch(/0x and 40 hexadecimal digits/);
    expect(err({ perDay: "0.0000001" })).toMatch(
      /limit per day must be an amount of TUSD with at most 6 decimals/,
    );
    expect(err({ token: `${COIN.network} ${COIN.asset}`, perPayment: "1.5" })).toMatch(
      /at most 0 decimals/,
    );
    expect(err({ perMonth: "-1" })).not.toBeNull();
    expect(err({ recipients: "only", recipientList: "nope" })).toBe(
      "This recipient is not an address: nope",
    );
    expect(err({ recipients: "only", recipientList: `${addr("b")}\n${addr("B")}` })).toMatch(
      /listed twice/,
    );
    const many = Array.from({ length: 101 }, (_, i) => `0x${i.toString(16).padStart(40, "0")}`);
    expect(err({ recipients: "only", recipientList: many.join("\n") })).toBe(
      "At most 100 recipients.",
    );
  });

  it("an empty list of recipients allows no one; any recipient is null", () => {
    expect(toRequest(form({ recipients: "only" }), [TOKEN])).toMatchObject({
      body: { allowed_recipients: [] },
    });
    expect(
      toRequest(form({ recipients: "only", recipientList: `${addr("b")}, ${addr("c")}` }), [TOKEN]),
    ).toMatchObject({ body: { allowed_recipients: [addr("b"), addr("c")] } });
  });
});

describe("setting a wallet's limits on /wallets", () => {
  it("adds a wallet with one PUT, then shows what the server has", async () => {
    const { api, puts } = fake([]);
    render(<WalletLimits api={api} />);
    const scope = await editor();
    type(scope, "Wallet address", addr("A"));
    type(scope, "Per payment, in TUSD", "2.25");
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    await screen.findByText("Saved.");
    expect(puts).toEqual([
      {
        network: TOKEN.network,
        asset: TOKEN.asset,
        wallet: addr("A"),
        max_per_payment: "2250000",
        max_per_day: null,
        max_per_month: null,
        allowed_recipients: null,
      },
    ]);
    expect(await screen.findByText(addr("a"))).toBeTruthy();
    expect(screen.getByText("2.25 TUSD")).toBeTruthy();
  });

  it("changes a wallet that has limits: the form starts from them; token and address stay", async () => {
    const { api, puts } = fake([row(addr("a"))]);
    render(<WalletLimits api={api} />);
    const scope = await editor();
    fireEvent.change(within(scope).getByLabelText("Wallet"), {
      target: { value: `${TOKEN.network} ${TOKEN.asset} ${addr("a")}` },
    });
    expect(within(scope).getByLabelText<HTMLInputElement>("Per payment, in TUSD").value).toBe(
      "1.5",
    );
    expect(within(scope).getByLabelText<HTMLInputElement>("Per day (UTC), in TUSD").value).toBe("");
    expect(within(scope).getByLabelText<HTMLInputElement>("Per month (UTC), in TUSD").value).toBe(
      "0",
    );
    expect(within(scope).getByLabelText<HTMLSelectElement>("Token").disabled).toBe(true);
    expect(within(scope).getByLabelText<HTMLInputElement>("Wallet address").readOnly).toBe(true);
    type(scope, "Per day (UTC), in TUSD", "10");
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    await screen.findByText("Saved.");
    expect(puts[0]).toMatchObject({
      wallet: addr("a"),
      max_per_day: "10000000",
      max_per_month: "0",
    });
  });

  it("a new wallet that already has limits is not sent: choose it to change it", async () => {
    const { api, puts } = fake([row(addr("a"))]);
    render(<WalletLimits api={api} />);
    const scope = await editor();
    type(scope, "Wallet address", addr("A"));
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    await within(scope).findByText(/already has limits for this token/);
    expect(puts).toEqual([]);
  });

  it("a form error is said and nothing is sent", async () => {
    const { api, puts } = fake([]);
    render(<WalletLimits api={api} />);
    const scope = await editor();
    type(scope, "Wallet address", "not an address");
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    expect((await within(scope).findByRole("alert")).textContent).toMatch(/0x and 40/);
    expect(puts).toEqual([]);
  });

  it("a refusal says nothing was changed and keeps the form as typed", async () => {
    const { api, puts, gets } = fake([], () =>
      Promise.reject(new ApiProblem({ status: 400, code: "validation_failed" })),
    );
    render(<WalletLimits api={api} />);
    const scope = await editor();
    type(scope, "Wallet address", addr("a"));
    type(scope, "Per payment, in TUSD", "1");
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    await screen.findByText(/Not saved: the server did not accept these limits/);
    expect(puts).toHaveLength(1);
    expect(gets()).toBe(1);
    expect(within(scope).getByLabelText<HTMLInputElement>("Per payment, in TUSD").value).toBe("1");
  });

  it("a lost answer is never sent again: the page reloads and says the outcome is unknown", async () => {
    const { api, puts, gets } = fake([], () => Promise.reject(new TypeError("network")));
    render(<WalletLimits api={api} />);
    const scope = await editor();
    type(scope, "Wallet address", addr("a"));
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    await screen.findByText(/may or may not be saved/);
    await waitFor(() => {
      expect(gets()).toBe(2);
    });
    expect(puts).toHaveLength(1);
  });

  it("each org's form offers only its own wallets", async () => {
    render(<WalletLimits api={fake([row(addr("b"))]).api} />);
    let scope = await editor();
    expect(
      within(scope)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toContain(`${addr("b")} (TUSD on eip155:84532)`);
    cleanup();
    render(<WalletLimits api={fake([row(addr("c"))]).api} />);
    scope = await editor();
    const text = scope.textContent ?? "";
    expect(text).toContain(addr("c"));
    expect(text).not.toContain(addr("b"));
  });

  it("without the token list, no form: amounts could not be read exactly", async () => {
    const api: WalletsApi = {
      listWalletLimits: (): Promise<WalletLimitList> =>
        Promise.resolve({ data: [row(addr("a"))], more: false }),
      setWalletLimit: () => Promise.reject(new Error("unused")),
    };
    render(<WalletLimits api={api} />);
    await screen.findByText(
      "Limits cannot be set here until this server lists the tokens it accepts.",
    );
    expect(screen.queryByRole("group", { name: "Set a wallet's limits" })).toBeNull();
  });
});
