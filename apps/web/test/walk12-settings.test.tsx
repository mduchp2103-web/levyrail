// Walk 12 (C5, levyrail-ops #4 8036209130): on Settings the group titles "Account" and
// "Organization" are not headings, so a screen reader meets the page's h1 first, and each names its
// list (W12-1); the Kill switch section draws no empty list when no key switch exists. Two
// workspaces each.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../src/App.js";
import { createApiClient } from "../src/api.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { UsageAndSwitch } from "../src/UsageAndSwitch.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(cleanup);

const SESSIONS = {
  a: {
    user: { id: "00000000-0000-4000-8000-0000000000aa", display_name: "Ann", email: "a@a.example" },
    org: { id: "00000000-0000-4000-8000-0000000000a1", name: "Workspace A" },
    expires_at: "2030-01-01T00:00:00Z",
  },
  b: {
    user: { id: "00000000-0000-4000-8000-0000000000bb", display_name: null, email: "b@b.example" },
    org: { id: "00000000-0000-4000-8000-0000000000b1", name: "Workspace B" },
    expires_at: "2030-01-01T00:00:00Z",
  },
} as const;
const json = (status: number, body: unknown) =>
  Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
  );

describe.each(["a", "b"] as const)("the Settings hub of workspace %s (W12-1)", (account) => {
  it("its group titles are not headings, and each names its list", async () => {
    window.history.replaceState(null, "", "/settings/general");
    const client = createApiClient(
      (url, init) => {
        const key = `${init?.method ?? "GET"} ${new URL(url instanceof Request ? url.url : url, "http://x").pathname}`;
        if (key === "GET /v1/session") return json(200, SESSIONS[account]);
        return new Promise<Response>(() => undefined);
      },
      () => "__Host-levyrail_csrf=csrf",
    );
    render(<App client={client} humanCheck={() => Promise.reject(new Error("not used"))} />);
    const nav = await screen.findByRole("navigation", { name: "Settings" });
    expect(within(nav).queryAllByRole("heading")).toEqual([]);
    expect(within(nav).getAllByRole("list").length).toBe(2);
    expect(within(nav).getByRole("list", { name: "Account" })).toBeTruthy();
    expect(within(nav).getByRole("list", { name: "Organization" })).toBeTruthy();
  });
});

describe.each([
  ["A", ORG_A],
  ["B", ORG_B],
])("the Kill switch section of org %s", (_name, org) => {
  it("draws no list when no key has a switch of its own", async () => {
    const fake = createFakeAccountApi(twoAccounts());
    fake.signInAs(org);
    render(<UsageAndSwitch api={fake} />);
    await screen.findByTestId("org-switch");
    for (const list of screen.queryAllByRole("list"))
      expect(within(list).queryAllByRole("listitem").length).toBeGreaterThan(0);
  });
});
