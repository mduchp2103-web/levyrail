import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem, RequestTimeout } from "../src/api.js";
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
  version: 1,
  ...over,
});

/** One org's server: the org comes from the session, so each fake holds one org's wallets. */
function fake(
  wallets: WalletLimit[],
  put?: (b: SetWalletLimit) => Promise<WalletLimit>,
  opts: { more?: boolean; getFailsAfter?: number } = {},
) {
  let data = structuredClone(wallets);
  const puts: SetWalletLimit[] = [];
  let gets = 0;
  const api: WalletsApi = {
    listWalletLimits: () => {
      gets += 1;
      if (opts.getFailsAfter !== undefined && gets > opts.getFailsAfter)
        return Promise.reject(new TypeError("network"));
      return Promise.resolve({
        data: structuredClone(data),
        more: opts.more ?? false,
        assets: [TOKEN, COIN],
      });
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
        if_version: null,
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
        if_version: null,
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
    type(scope, "Per payment, in TUSD", "1");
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
    type(scope, "Per payment, in TUSD", "1");
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    await screen.findByText(/may or may not be saved/);
    await waitFor(() => {
      expect(gets()).toBe(2);
    });
    expect(puts).toHaveLength(1);
  });

  it("a page shows only the wallets its own list answer holds", async () => {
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
    const text = scope.textContent;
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

  it("an unknown save whose reload also fails does not claim the table shows the server", async () => {
    const { api, puts } = fake([], () => Promise.reject(new TypeError("network")), {
      getFailsAfter: 1,
    });
    render(<WalletLimits api={api} />);
    const scope = await editor();
    type(scope, "Wallet address", addr("a"));
    type(scope, "Per payment, in TUSD", "1");
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    await screen.findByText(/may or may not be saved\. The limits could not be reloaded/);
    expect(document.body.textContent).not.toContain("The table shows what the server has now");
    expect(puts).toHaveLength(1);
  });

  it("after an unknown save the message stays with the reloaded table, and the form starts empty", async () => {
    const { api } = fake([], () => Promise.reject(new TypeError("network")));
    render(<WalletLimits api={api} />);
    let scope = await editor();
    type(scope, "Wallet address", addr("a"));
    type(scope, "Per payment, in TUSD", "1");
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    await screen.findByText(/The table shows what the server has now/);
    scope = await editor();
    expect(within(scope).getByLabelText<HTMLInputElement>("Wallet address").value).toBe("");
  });

  it("with more than 100 wallets, a new wallet is sent as a create only: a hidden wallet's limits are refused, never replaced", async () => {
    const { api, puts } = fake(
      [row(addr("b"))],
      () => Promise.reject(new ApiProblem({ status: 409, code: "version_conflict" })),
      {
        more: true,
      },
    );
    render(<WalletLimits api={api} />);
    const scope = await editor();
    expect(scope.textContent).toContain("a wallet not shown above may already have limits");
    expect(scope.textContent).toContain("If it has, this save is refused and nothing is changed.");
    type(scope, "Wallet address", addr("a"));
    type(scope, "Per payment, in TUSD", "1");
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    await screen.findByText(
      "This wallet already has limits that are not shown here; nothing was changed.",
    );
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({
      wallet: addr("a"),
      max_per_payment: "1000000",
      if_version: null,
    });
    // The draft is kept: the same form, with what was typed.
    expect(scope.isConnected).toBe(true);
    expect(within(scope).getByLabelText<HTMLInputElement>("Wallet address").value).toBe(addr("a"));
    expect(within(scope).getByLabelText<HTMLInputElement>("Per payment, in TUSD").value).toBe("1");
  });

  it("no limit of any kind and any recipient needs an explicit tick", async () => {
    expect(toRequest(form(), [TOKEN])).toEqual({
      error:
        "This wallet would have no limit of any kind: tick “No limit of any kind” to save it that way.",
    });
    expect(toRequest(form({ confirmOpen: true }), [TOKEN])).toMatchObject({
      body: { max_per_payment: null, allowed_recipients: null },
    });
    const { api, puts } = fake([]);
    render(<WalletLimits api={api} />);
    const scope = await editor();
    type(scope, "Wallet address", addr("a"));
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    await within(scope).findByText(/no limit of any kind/);
    expect(puts).toEqual([]);
    fireEvent.click(within(scope).getByLabelText("No limit of any kind"));
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    await screen.findByText("Saved.");
    expect(puts).toHaveLength(1);
  });

  it("two clicks and a submit while the save is on its way send one PUT", async () => {
    let answer: (w: WalletLimit) => void = () => undefined;
    const { api, puts } = fake([], () => new Promise((r) => (answer = r)));
    render(<WalletLimits api={api} />);
    const scope = await editor();
    type(scope, "Wallet address", addr("a"));
    type(scope, "Per payment, in TUSD", "1");
    const button = within(scope).getByRole("button", { name: "Save these limits" });
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.submit(button.closest("form") as HTMLFormElement);
    answer(row(addr("a")));
    await screen.findByText("Saved.");
    expect(puts).toHaveLength(1);
  });

  it("'Saved.' goes once the next edit starts", async () => {
    const { api } = fake([]);
    render(<WalletLimits api={api} />);
    let scope = await editor();
    type(scope, "Wallet address", addr("a"));
    type(scope, "Per payment, in TUSD", "1");
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    await screen.findByText("Saved.");
    scope = await editor();
    type(scope, "Wallet address", "x");
    expect(screen.queryByText("Saved.")).toBeNull();
  });

  it("other refusals show their code; a server error is an unknown outcome", async () => {
    let next: Error = new ApiProblem({ status: 403, code: "forbidden_scope" });
    const { api, gets } = fake([], () => Promise.reject(next));
    render(<WalletLimits api={api} />);
    let scope = await editor();
    type(scope, "Wallet address", addr("a"));
    type(scope, "Per payment, in TUSD", "1");
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    await screen.findByText("Not saved (forbidden_scope). Nothing was changed.");
    next = new ApiProblem({ status: 503, code: "service_unavailable" });
    scope = await editor();
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    await screen.findByText(/may or may not be saved/);
    expect(gets()).toBe(2);
  });

  it("the recipients are typed in the form, and an existing list starts in it", async () => {
    const { api, puts } = fake([row(addr("b"), { allowed_recipients: [addr("c")] })]);
    render(<WalletLimits api={api} />);
    let scope = await editor();
    fireEvent.change(within(scope).getByLabelText("Wallet"), {
      target: { value: `${TOKEN.network} ${TOKEN.asset} ${addr("b")}` },
    });
    expect(within(scope).getByLabelText<HTMLInputElement>("Only these addresses").checked).toBe(
      true,
    );
    expect(within(scope).getByLabelText<HTMLTextAreaElement>(/Addresses, one per line/).value).toBe(
      addr("c"),
    );
    // Back to a new wallet: the form starts over.
    fireEvent.change(within(scope).getByLabelText("Wallet"), { target: { value: "" } });
    expect(within(scope).getByLabelText<HTMLInputElement>("Any recipient").checked).toBe(true);
    scope = await editor();
    type(scope, "Wallet address", addr("a"));
    fireEvent.click(within(scope).getByLabelText("Only these addresses"));
    fireEvent.change(within(scope).getByLabelText(/Addresses, one per line/), {
      target: { value: `${addr("d")}\n${addr("e")}` },
    });
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    await screen.findByText("Saved.");
    expect(puts[0]?.allowed_recipients).toEqual([addr("d"), addr("e")]);
  });

  it("a decimal comma and a long pasted recipient get short, plain errors", () => {
    expect(toRequest(form({ perPayment: "1,5" }), [TOKEN])).toEqual({
      error: "Use a point for decimals, such as 1.5 (the limit per payment).",
    });
    const blob = "x".repeat(500);
    const r = toRequest(form({ recipients: "only", recipientList: blob }), [TOKEN]);
    expect("error" in r && r.error.length < 120).toBe(true);
  });

  it("the 'No limit of any kind' tick is dropped once the form has a limit again", async () => {
    const { api, puts } = fake([]);
    render(<WalletLimits api={api} />);
    const scope = await editor();
    type(scope, "Wallet address", addr("a"));
    fireEvent.click(within(scope).getByLabelText("No limit of any kind"));
    type(scope, "Per payment, in TUSD", "1");
    type(scope, "Per payment, in TUSD", "");
    expect(within(scope).getByLabelText<HTMLInputElement>("No limit of any kind").checked).toBe(
      false,
    );
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    await within(scope).findByText(/no limit of any kind/);
    expect(puts).toEqual([]);
  });

  it("says a save replaces the wallet's limits whole, and that a save made after someone else's is refused", async () => {
    const { api } = fake([]);
    render(<WalletLimits api={api} />);
    const scope = await editor();
    expect(
      within(scope).getByText(
        "Saving replaces all of this wallet's limits. If someone else saved since this form opened, your save is refused and the current limits are reloaded.",
      ),
    ).toBeTruthy();
    expect(within(scope).queryByText(/replaced by yours/)).toBeNull();
  });

  it("a wallet whose limits cannot be read exactly is not offered, so a limit never turns into none", async () => {
    const BAD: WalletAsset = {
      ...TOKEN,
      asset: `0x${"9".repeat(40)}`,
      symbol: "BAD",
      decimals: 99,
    };
    const { api, puts } = fake([
      row(addr("c"), { asset: BAD.asset, max_per_payment: null, max_per_month: "0" }),
      row(addr("d"), { max_per_payment: "007" }),
      row(addr("e")),
    ]);
    const withBad: WalletsApi = {
      ...api,
      listWalletLimits: () =>
        api.listWalletLimits().then((l) => ({ ...l, assets: [...(l.assets ?? []), BAD] })),
    };
    render(<WalletLimits api={withBad} />);
    const scope = await editor();
    const options = within(scope)
      .getAllByRole("option")
      .map((o) => o.textContent);
    expect(options.some((o) => o.startsWith(addr("c")))).toBe(false);
    expect(options.some((o) => o.startsWith(addr("d")))).toBe(false);
    expect(options.some((o) => o.startsWith(addr("e")))).toBe(true);
    expect(scope.textContent).toContain("cannot be read exactly, so they cannot be changed here");
    expect(puts).toEqual([]);
  });

  it("an existing wallet saves without the replace tick when more is true; with more false there is no tick", async () => {
    const { api, puts } = fake([row(addr("b"))], undefined, { more: true });
    render(<WalletLimits api={api} />);
    let scope = await editor();
    fireEvent.change(within(scope).getByLabelText("Wallet"), {
      target: { value: `${TOKEN.network} ${TOKEN.asset} ${addr("b")}` },
    });
    expect(within(scope).queryByLabelText("Replace its limits if it has some")).toBeNull();
    type(scope, "Per payment, in TUSD", "2");
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    await screen.findByText("Saved.");
    expect(puts).toHaveLength(1);
    cleanup();
    const plain = fake([], undefined, { more: false });
    render(<WalletLimits api={plain.api} />);
    scope = await editor();
    expect(within(scope).queryByLabelText("Replace its limits if it has some")).toBeNull();
    type(scope, "Wallet address", addr("a"));
    type(scope, "Per payment, in TUSD", "1");
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    await screen.findByText("Saved.");
    expect(plain.puts).toHaveLength(1);
  });

  it("a create refused because a hidden wallet has limits keeps the changed address and values, sent once", async () => {
    const { api, puts } = fake(
      [],
      () => Promise.reject(new ApiProblem({ status: 409, code: "version_conflict" })),
      {
        more: true,
      },
    );
    render(<WalletLimits api={api} />);
    const scope = await editor();
    expect(within(scope).queryByLabelText("Replace its limits if it has some")).toBeNull();
    type(scope, "Wallet address", addr("a"));
    type(scope, "Wallet address", addr("f"));
    type(scope, "Per payment, in TUSD", "1");
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    await screen.findByText(
      "This wallet already has limits that are not shown here; nothing was changed.",
    );
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({ wallet: addr("f"), if_version: null });
    expect(within(scope).getByLabelText<HTMLInputElement>("Wallet address").value).toBe(addr("f"));
    expect(within(scope).getByLabelText<HTMLInputElement>("Per payment, in TUSD").value).toBe("1");
  });

  it("the 'No limit of any kind' save sends no limit at all; an empty recipient list needs no tick", async () => {
    const { api, puts } = fake([]);
    render(<WalletLimits api={api} />);
    let scope = await editor();
    type(scope, "Wallet address", addr("a"));
    fireEvent.click(within(scope).getByLabelText("No limit of any kind"));
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    await screen.findByText("Saved.");
    expect(puts[0]).toMatchObject({
      max_per_payment: null,
      max_per_day: null,
      max_per_month: null,
      allowed_recipients: null,
    });
    expect(toRequest(form({ recipients: "only", recipientList: "" }), [TOKEN])).toMatchObject({
      body: { allowed_recipients: [] },
    });
    cleanup();
    const existing = fake([row(addr("b"), { max_per_payment: "1", max_per_month: null })]);
    render(<WalletLimits api={existing.api} />);
    scope = await editor();
    fireEvent.change(within(scope).getByLabelText("Wallet"), {
      target: { value: `${TOKEN.network} ${TOKEN.asset} ${addr("b")}` },
    });
    type(scope, "Per payment, in TUSD", "");
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    await within(scope).findByText(/no limit of any kind/);
    expect(existing.puts).toEqual([]);
  });

  it.each([
    [new ApiProblem({ status: 400, code: "invalid_response" })],
    [new RequestTimeout("slow")],
  ])("%s is an unknown outcome, never 'Nothing was changed'", async (err) => {
    const { api } = fake([], () => Promise.reject(err));
    render(<WalletLimits api={api} />);
    const scope = await editor();
    type(scope, "Wallet address", addr("a"));
    type(scope, "Per payment, in TUSD", "1");
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    await screen.findByText(/may or may not be saved/);
    expect(screen.queryByText(/Nothing was changed/)).toBeNull();
  });

  it("a refused save explains a changed session and a rate limit in plain words", async () => {
    const cases: [string, number, RegExp][] = [
      ["session_changed", 409, /another session is signed in/],
      ["rate_limited", 429, /too many requests/],
    ];
    for (const [code, status, text] of cases) {
      const { api } = fake([], () => Promise.reject(new ApiProblem({ status, code })));
      render(<WalletLimits api={api} />);
      const scope = await editor();
      type(scope, "Wallet address", addr("a"));
      type(scope, "Per payment, in TUSD", "1");
      fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
      expect((await screen.findByText(text)).textContent).toContain("Nothing was changed.");
      cleanup();
    }
  });

  it("an unknown save whose reload was overtaken by a newer load claims neither outcome of the reload", async () => {
    let gets = 0;
    let release: (() => void) | null = null;
    const base = fake([], () => Promise.reject(new TypeError("network")));
    const api: WalletsApi = {
      ...base.api,
      listWalletLimits: () => {
        gets += 1;
        if (gets === 2)
          return new Promise<never>((_, reject) => {
            release = () => {
              reject(new TypeError("late"));
            };
          });
        return base.api.listWalletLimits();
      },
    };
    const { rerender } = render(<WalletLimits api={api} />);
    const scope = await editor();
    type(scope, "Wallet address", addr("a"));
    type(scope, "Per payment, in TUSD", "1");
    fireEvent.click(within(scope).getByRole("button", { name: "Save these limits" }));
    await waitFor(() => {
      expect(gets).toBe(2);
    });
    rerender(<WalletLimits api={{ ...api }} />);
    await editor();
    await act(async () => {
      release?.();
      await Promise.resolve();
    });
    const said = await screen.findByText(/may or may not be saved/);
    expect(said.textContent).not.toContain("could not be reloaded");
    expect(said.textContent).toMatch(/check the wallet before you save again/i);
  });
});
