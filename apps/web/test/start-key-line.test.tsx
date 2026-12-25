import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeAccountApi } from "../src/fake-account.js";
import { Onboarding } from "../src/Onboarding.js";
import type { ActionList } from "../src/planned.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B, USER_A, USER_B } from "./fixtures.js";

afterEach(cleanup);

// Walk 18: a key made on the API keys page (where the Overview checklist sends people), or before
// a reload, never showed the line that puts it in the terminal, so step 3's "the same terminal"
// had no key in it. Step 3 now carries that line whenever the key step is not showing it.
const LINE = "read -rs LEVYRAIL_API_KEY && export LEVYRAIL_API_KEY";
const stepLine = () =>
  screen.queryByRole("region", { name: "Command that reads the key you copied" });

describe.each([
  [ORG_A, USER_A],
  [ORG_B, USER_B],
])("/start in %s: the line that reads the key", (org, user) => {
  const page = () => {
    const account = createFakeAccountApi(twoAccounts());
    account.signInAs(org);
    const api = {
      listActions: (): Promise<ActionList> => Promise.resolve({ data: [], next_cursor: null }),
      createApiKey: (body: Parameters<typeof account.createApiKey>[0]) =>
        account.createApiKey(body),
    };
    render(<Onboarding api={api} userId={user} workspace="Sample workspace" pollMs={60_000} />);
  };

  it("is in step 3 before any key is made here", () => {
    page();
    expect(stepLine()?.textContent).toBe(LINE);
    expect(
      screen.getByText(/If the key is not in this terminal yet, run this line first/),
    ).toBeTruthy();
  });

  it("is said once while the new key is on screen, and back in step 3 after it is copied", async () => {
    page();
    fireEvent.click(screen.getByRole("button", { name: "Create the key for sample-agent" }));
    await screen.findByTestId("new-key");
    expect(screen.getAllByText(LINE)).toHaveLength(1);
    expect(stepLine()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "I have copied it" }));
    expect(stepLine()?.textContent).toBe(LINE);
    expect(screen.getAllByText(LINE)).toHaveLength(1);
  });
});
