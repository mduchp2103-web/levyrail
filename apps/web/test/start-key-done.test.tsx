import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeAccountApi } from "../src/fake-account.js";
import { Onboarding } from "../src/Onboarding.js";
import type { ActionList } from "../src/planned.js";
import type { SetupApi } from "../src/SetupChecklist.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B, USER_A, USER_B } from "./fixtures.js";

afterEach(cleanup);
beforeEach(() => {
  window.localStorage.clear();
});

// Walk 18 finding 3: /start offered "Create the key for sample-agent" while its own checklist said
// the key step was done. Org B has an agent key; org A has none (twoAccounts).
function page(org: string, user: string) {
  const account = createFakeAccountApi(twoAccounts());
  account.signInAs(org);
  const api = {
    listActions: (): Promise<ActionList> => Promise.resolve({ data: [], next_cursor: null }),
    createApiKey: (body: Parameters<typeof account.createApiKey>[0]) => account.createApiKey(body),
  };
  const setup: SetupApi = {
    listApiKeys: (cursor) => account.listApiKeys(cursor),
    listChatIdentities: () => Promise.resolve({ identities: [] }),
    getPolicy: () => Promise.resolve({ version: null }),
  };
  render(
    <Onboarding
      api={api}
      setup={setup}
      userId={user}
      workspace="Sample workspace"
      pollMs={60_000}
    />,
  );
}

describe("/start's key step", () => {
  it("in a workspace that has an agent key: says so and offers another, not the first", async () => {
    page(ORG_B, USER_B);
    expect(
      await screen.findByText(
        /Your workspace already has an agent key\. If it is not in this terminal yet, step 3 shows how to put it there\./,
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create the key for sample-agent" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Create another key" }));
    expect(await screen.findByTestId("new-key")).toBeTruthy();
  });

  it("in a workspace with no agent key: offers the first, as before", async () => {
    page(ORG_A, USER_A);
    await waitFor(() => {
      expect(screen.getByTestId("setup-key").getAttribute("data-state")).toBe("todo");
    });
    expect(
      await screen.findByRole("button", { name: "Create the key for sample-agent" }),
    ).toBeTruthy();
    expect(screen.queryByText(/already has an agent key/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Create another key" })).toBeNull();
  });
});
