import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem, type ApiClient } from "../src/api.js";
import { fakeScreenRoutes } from "../src/dev/fake-screens.js";
import { ORG, ORG_B, SAMPLE_SCREENS } from "../src/dev/sample-orgs.js";
import { CONFLICT, WalletLimits } from "../src/WalletLimits.js";
import {
  type SetWalletLimit,
  type WalletLimit,
  type WalletsApi,
  createWalletsApi,
} from "../src/wallets.js";
import { drop, focused } from "./keyboard-helpers.js";

afterEach(cleanup);

/**
 * ADR-009a §2.2 on the web: a save names the version it was made from, and a stale one is refused
 * with 409 version_conflict, nothing written. One dev-fake server holds both workspaces; the
 * workspace comes from the session, never from the body (hard rule 2).
 */
function server() {
  let signedIn: string | null = null;
  const routes = fakeScreenRoutes(
    SAMPLE_SCREENS,
    () => signedIn,
    () => new Date(),
  );
  const puts: { org: string; body: SetWalletLimit }[] = [];
  const as = (org: string): WalletsApi => {
    const client: ApiClient = {
      request: <T,>(method: string, path: string, body?: unknown) => {
        const [bare = "", query = ""] = path.split("?");
        for (const [m, re, answer] of routes) {
          const hit = m === method ? re.exec(bare) : null;
          if (hit === null) continue;
          // The answer reads the session in the next microtask; the calls here never overlap.
          signedIn = org;
          return answer(hit[1] ?? query, body) as Promise<T>;
        }
        return Promise.reject(new ApiProblem({ status: 404, code: "not_found" }));
      },
      resetScope: () => undefined,
    };
    const api = createWalletsApi(client);
    return {
      listWalletLimits: () => api.listWalletLimits(),
      setWalletLimit: (body) => {
        puts.push({ org, body: structuredClone(body) });
        return api.setWalletLimit(body);
      },
    };
  };
  return { as, puts };
}

const WALLET = {
  [ORG]: { wallet: "0x00000000000000000000000000000000000a0001", version: 3 },
  [ORG_B]: { wallet: "0x00000000000000000000000000000000000b0001", version: 1 },
} as const;
/** A stored row's request fields only: the answer's totals, updated_at and version are refused. */
const requestOf = (w: WalletLimit) => ({
  network: w.network,
  asset: w.asset,
  wallet: w.wallet,
  max_per_payment: w.max_per_payment,
  max_per_day: w.max_per_day,
  max_per_month: w.max_per_month,
  allowed_recipients: w.allowed_recipients,
});
const editor = () => screen.findByRole("group", { name: "Set a wallet's limits" });
const type = (scope: HTMLElement, label: string, value: string) => {
  fireEvent.change(within(scope).getByLabelText(label), { target: { value } });
};
const field = (scope: HTMLElement, label: string | RegExp) =>
  within(scope).getByLabelText<HTMLInputElement>(label);
/** Chooses the workspace's sample wallet in the form, so the form starts from its stored row. */
async function openSample(api: WalletsApi, org: keyof typeof WALLET) {
  const [row] = (await api.listWalletLimits()).data;
  if (row?.wallet !== WALLET[org].wallet) throw new Error("not the sample wallet");
  const scope = await editor();
  fireEvent.change(within(scope).getByLabelText("Wallet"), {
    target: { value: `${row.network} ${row.asset} ${row.wallet}` },
  });
  return scope;
}
function save(scope: HTMLElement) {
  const button = within(scope).getByRole("button", { name: "Save these limits" });
  button.focus();
  fireEvent.click(button);
  drop();
}

describe.each([
  ["A", ORG, ORG_B],
  ["B", ORG_B, ORG],
] as const)("if_version on a wallet-limit save (workspace %s)", (_, mine, other) => {
  it("a new wallet is sent with if_version null and is stored at version 1", async () => {
    const { as, puts } = server();
    const theirsBefore = await as(other).listWalletLimits();
    render(<WalletLimits api={as(mine)} />);
    const scope = await editor();
    type(scope, "Wallet address", `0x${"5".repeat(40)}`);
    fireEvent.change(within(scope).getByLabelText(/^Per payment/), { target: { value: "2" } });
    save(scope);
    await screen.findByText("Saved.");
    expect(puts).toEqual([
      { org: mine, body: expect.objectContaining({ if_version: null }) as unknown },
    ]);
    const after = (await as(mine).listWalletLimits()).data;
    expect(after.find((w) => w.wallet === `0x${"5".repeat(40)}`)?.version).toBe(1);
    expect(await as(other).listWalletLimits()).toEqual(theirsBefore);
  });

  it("an edit is sent with the version it was loaded from, and the version moves by one", async () => {
    const { as, puts } = server();
    const theirsBefore = await as(other).listWalletLimits();
    render(<WalletLimits api={as(mine)} />);
    const scope = await openSample(as(mine), mine);
    fireEvent.change(within(scope).getByLabelText(/^Per day/), { target: { value: "9" } });
    save(scope);
    await screen.findByText("Saved.");
    expect(puts).toEqual([
      {
        org: mine,
        body: expect.objectContaining({
          wallet: WALLET[mine].wallet,
          max_per_day: "9000000",
          if_version: WALLET[mine].version,
        }) as unknown,
      },
    ]);
    const [row] = (await as(mine).listWalletLimits()).data;
    expect(row).toMatchObject({ max_per_day: "9000000", version: WALLET[mine].version + 1 });
    expect(await as(other).listWalletLimits()).toEqual(theirsBefore);
  });

  it("a save made from a stale version is refused: the message takes the focus, the draft stays, nothing is written", async () => {
    const { as, puts } = server();
    const theirsBefore = await as(other).listWalletLimits();
    render(<WalletLimits api={as(mine)} />);
    const scope = await openSample(as(mine), mine);
    // Another person of the same workspace saves first.
    const [loaded] = (await as(mine).listWalletLimits()).data;
    if (loaded === undefined) throw new Error("no sample wallet");
    const version = loaded.version;
    await as(mine).setWalletLimit({ ...requestOf(loaded), max_per_day: "0", if_version: version });
    const stored = await as(mine).listWalletLimits();
    expect(stored.data[0]).toMatchObject({ max_per_day: "0", version: version + 1 });

    fireEvent.change(within(scope).getByLabelText(/^Per day/), { target: { value: "42" } });
    save(scope);
    const alert = await screen.findByText(CONFLICT);
    expect(alert.getAttribute("role")).toBe("alert");
    await waitFor(() => {
      expect(focused()).toBe(alert);
    });
    expect(puts.at(-1)).toEqual({
      org: mine,
      body: expect.objectContaining({ max_per_day: "42000000", if_version: version }) as unknown,
    });
    // The draft is still in the form, not sent again and not silently dropped.
    expect(scope.isConnected).toBe(true);
    expect(field(scope, "Wallet address").value).toBe(WALLET[mine].wallet);
    expect(field(scope, /^Per day/).value).toBe("42");
    expect(puts).toHaveLength(2);
    // Nothing written: the stored row is the other person's save, and the other workspace is as it was.
    expect(await as(mine).listWalletLimits()).toEqual(stored);
    expect(await as(other).listWalletLimits()).toEqual(theirsBefore);
  });

  it("Reload shows the current limits in a new form, and a save from it is accepted", async () => {
    const { as, puts } = server();
    render(<WalletLimits api={as(mine)} />);
    const scope = await openSample(as(mine), mine);
    const [loaded] = (await as(mine).listWalletLimits()).data;
    if (loaded === undefined) throw new Error("no sample wallet");
    const version = loaded.version;
    await as(mine).setWalletLimit({ ...requestOf(loaded), max_per_day: "0", if_version: version });
    fireEvent.change(within(scope).getByLabelText(/^Per day/), { target: { value: "42" } });
    save(scope);
    const alert = await screen.findByText(CONFLICT);
    fireEvent.click(within(alert).getByRole("button", { name: "Reload" }));
    const done = await screen.findByText("Reloaded: the table shows the current limits.");
    await waitFor(() => {
      expect(focused()).toBe(done);
    });
    expect(screen.queryByText(CONFLICT)).toBeNull();
    const again = await openSample(as(mine), mine);
    expect(field(again, /^Per day/).value).toBe("0");
    fireEvent.change(within(again).getByLabelText(/^Per day/), { target: { value: "1" } });
    save(again);
    await screen.findByText("Saved.");
    expect(puts.at(-1)?.body).toMatchObject({ max_per_day: "1000000", if_version: version + 1 });
  });
});

describe("the dev fake's version check (ADR-009a §2.2)", () => {
  const body = (more: Partial<SetWalletLimit> = {}): SetWalletLimit => ({
    network: "eip155:84532",
    asset: SAMPLE_SCREENS[0]?.wallets[0]?.asset ?? "",
    wallet: `0x${"6".repeat(40)}`,
    max_per_payment: "1",
    max_per_day: null,
    max_per_month: null,
    allowed_recipients: null,
    if_version: null,
    ...more,
  });
  const conflict = { problem: { status: 409, code: "version_conflict" } };

  it("refuses a create of a row that exists and a replace of a row that does not, writing nothing", async () => {
    const { as } = server();
    const a = as(ORG);
    const b = as(ORG_B);
    const before = { a: await a.listWalletLimits(), b: await b.listWalletLimits() };
    await expect(a.setWalletLimit(body({ if_version: 1 }))).rejects.toMatchObject(conflict);
    const sample = before.a.data[0];
    if (sample === undefined) throw new Error("no sample wallet");
    await expect(
      a.setWalletLimit(body({ wallet: sample.wallet, if_version: null })),
    ).rejects.toMatchObject(conflict);
    expect(await a.listWalletLimits()).toEqual(before.a);
    expect(await b.listWalletLimits()).toEqual(before.b);
  });

  it("a version of one workspace's row never matches the other's: each has its own row", async () => {
    const { as } = server();
    const a = as(ORG);
    const b = as(ORG_B);
    expect((await a.setWalletLimit(body())).version).toBe(1);
    // The same wallet key in the other workspace has no row yet: a version is a conflict there.
    await expect(b.setWalletLimit(body({ if_version: 1 }))).rejects.toMatchObject(conflict);
    expect((await b.setWalletLimit(body())).version).toBe(1);
    expect((await a.setWalletLimit(body({ if_version: 1 }))).version).toBe(2);
    expect((await b.listWalletLimits()).data.find((w) => w.wallet === body().wallet)?.version).toBe(
      1,
    );
  });

  it.each([
    ["missing", undefined],
    ["zero", 0],
    ["a fraction", 1.5],
    ["a string", "1"],
    ["above 32 bits", 2147483648],
  ])("an if_version that is %s is a 400, before the version is checked", async (_, v) => {
    const { as } = server();
    const sent: Record<string, unknown> = { ...body(), if_version: v };
    if (v === undefined) delete sent["if_version"];
    await expect(as(ORG).setWalletLimit(sent as unknown as SetWalletLimit)).rejects.toMatchObject({
      problem: { status: 400, code: "validation_failed" },
    });
  });
});
