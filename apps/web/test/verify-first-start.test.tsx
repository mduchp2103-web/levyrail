// The maintainer's path that needs no plan (8135868321; C9 row 2 of 8136297250): /start names it
// before its timed steps, with a link to Connections. The steps and the clock stay. Two workspaces.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeAccountApi } from "../src/fake-account.js";
import { Onboarding } from "../src/Onboarding.js";
import type { ActionList } from "../src/planned.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B, USER_A, USER_B } from "./fixtures.js";

afterEach(cleanup);
beforeEach(() => {
  window.localStorage.clear();
});

const LINE =
  "Only want to check what your agent wrote? Connect a source on the Connections page; your agent then calls verify. The steps below hold an action until you approve it.";

describe.each([
  [ORG_A, USER_A],
  [ORG_B, USER_B],
])("/start (org %s)", (org, user) => {
  it("names the verify path first, with a link to Connections, before the timed steps", async () => {
    const account = createFakeAccountApi(twoAccounts());
    account.signInAs(org);
    render(
      <Onboarding
        api={{
          listActions: (): Promise<ActionList> => Promise.resolve({ data: [], next_cursor: null }),
          createApiKey: (body) => account.createApiKey(body),
        }}
        userId={user}
        workspace="Sample workspace"
        pollMs={60_000}
      />,
    );
    const line = await screen.findByText((_, el) => el?.tagName === "P" && el.textContent === LINE);
    const link = screen.getByRole("link", { name: "Connections page" });
    expect(link.getAttribute("href")).toBe("/connections");
    expect(line.contains(link)).toBe(true);
    const firstStep = screen.getByRole("heading", { level: 2, name: "Your workspace" });
    expect(line.compareDocumentPosition(firstStep) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
