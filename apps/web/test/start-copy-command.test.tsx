import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeAccountApi } from "../src/fake-account.js";
import { Onboarding } from "../src/Onboarding.js";
import type { ActionList } from "../src/planned.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B, USER_A, USER_B } from "./fixtures.js";

afterEach(cleanup);

// Walk 18: the curls on /start had no Copy button; at 390 they are cut at the edge and their JSON
// has escaped quotes. Each now has one that copies exactly the block above it.
describe.each([
  [ORG_A, USER_A],
  [ORG_B, USER_B],
])("/start in %s: Copy beside each command", (org, user) => {
  const page = (copy: (text: string) => Promise<void>) => {
    const account = createFakeAccountApi(twoAccounts());
    account.signInAs(org);
    const api = {
      listActions: (): Promise<ActionList> => Promise.resolve({ data: [], next_cursor: null }),
      createApiKey: (body: Parameters<typeof account.createApiKey>[0]) =>
        account.createApiKey(body),
    };
    render(
      <Onboarding
        api={api}
        userId={user}
        workspace="Sample workspace"
        pollMs={60_000}
        copy={copy}
      />,
    );
  };

  it.each([
    ["Copy the command that proposes", "script"],
    ["Copy the command that executes and reports", "script-execute"],
  ])("%s copies exactly the block above it", async (name, testId) => {
    const copied: string[] = [];
    page((text) => {
      copied.push(text);
      return Promise.resolve();
    });
    fireEvent.click(screen.getByRole("button", { name }));
    expect(await screen.findByText("Copied.")).toBeTruthy();
    expect(copied).toEqual([screen.getByTestId(testId).textContent]);
    expect(copied[0]).toMatch(/^curl /m);
  });

  it("says so when the clipboard refuses", async () => {
    page(() => Promise.reject(new Error("denied")));
    fireEvent.click(screen.getByRole("button", { name: "Copy the command that proposes" }));
    expect(await screen.findByText("Could not copy: select the command and copy it.")).toBeTruthy();
  });
});
