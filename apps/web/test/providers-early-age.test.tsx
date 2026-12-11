// An early answer for the sign-in buttons is used only while it is fresh (C7 nit on #1260,
// 7613187730): when no sign-in screen came then (the session was still valid), a sign-in screen
// after a later sign-out asks for the list again instead of showing one that may be hours old.
// Two tenants: A's and B's clients, each with its own list.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ApiClient } from "../src/api.js";
import { EARLY_MS, OAuthSignIn, prefetchProviders } from "../src/OAuthSignIn.js";

afterEach(cleanup);
const noHumanCheck = () => Promise.reject(new Error("not used"));

/** A client whose provider list is `lists[n]` at its n-th ask. */
function client(lists: string[][]) {
  let asks = 0;
  const api = {
    request: (_method: string, path: string) => {
      if (path !== "/v1/auth/providers") return Promise.reject(new TypeError("network"));
      const list = lists[Math.min(asks, lists.length - 1)] ?? [];
      asks += 1;
      return Promise.resolve({ providers: list });
    },
  } as unknown as ApiClient;
  return { api, asks: () => asks };
}

describe("an early provider list", () => {
  it.each([
    ["A", ["google", "github"], ["github"]],
    ["B", ["github"], ["google"]],
  ])("tenant %s: older than the limit, the list is asked for again", async (_, first, later) => {
    let time = 1_000_000;
    const now = () => time;
    const c = client([first, later]);
    prefetchProviders(c.api, now);
    time += EARLY_MS + 1;
    render(<OAuthSignIn api={c.api} humanCheck={noHumanCheck} now={now} />);
    const label = later[0] === "google" ? "Continue with Google" : "Continue with GitHub";
    await screen.findByRole("button", { name: label });
    expect(c.asks()).toBe(2);
    expect(screen.getAllByRole("button", { name: /^Continue with / })).toHaveLength(1);
  });

  it("within the limit, the early answer is used and nothing more is asked", async () => {
    let time = 1_000_000;
    const now = () => time;
    const c = client([["google"], ["github"]]);
    prefetchProviders(c.api, now);
    time += EARLY_MS;
    render(<OAuthSignIn api={c.api} humanCheck={noHumanCheck} now={now} />);
    await screen.findByRole("button", { name: "Continue with Google" });
    expect(c.asks()).toBe(1);
  });

  it("a second early read after the limit replaces the old one", async () => {
    let time = 1_000_000;
    const now = () => time;
    const c = client([["google"], ["github"]]);
    prefetchProviders(c.api, now);
    time += EARLY_MS + 1;
    prefetchProviders(c.api, now);
    render(<OAuthSignIn api={c.api} humanCheck={noHumanCheck} now={now} />);
    await screen.findByRole("button", { name: "Continue with GitHub" });
    expect(c.asks()).toBe(2);
  });
});
