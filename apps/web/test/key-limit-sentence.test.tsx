// The key limit says what a live key is and what to do, on every page that creates a key.
// The API gives no number for the limit, so no page shows one.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiKeys } from "../src/ApiKeys.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { Install } from "../src/Install.js";
import { Onboarding } from "../src/Onboarding.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B, USER_A, USER_B } from "./fixtures.js";

afterEach(cleanup);
beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
});

const LIVE =
  "This workspace has the maximum number of live keys. A live key is one that is not revoked:";
const API_KEYS = `${LIVE} revoke a key you no longer use, then create the new one.`;
const INSTALL = `${LIVE} revoke a key you no longer use on the API keys page, then copy the install prompt again.`;
const ONBOARDING = `${LIVE} revoke a key you no longer use on the API keys page, then create the new one.`;

/** Each org's fake is already at its limit: the next create is refused with key_limit_reached. */
function atLimit(orgId: string) {
  // A has no key and B has one live key (fixtures-account), so the limit is the count of live keys.
  const fake = createFakeAccountApi(twoAccounts(), { maxKeys: orgId === ORG_A ? 0 : 1 });
  fake.signInAs(orgId);
  return fake;
}
const alertText = async () =>
  (await screen.findByText(/live keys/, { selector: "[role='alert']" })).textContent;

describe.each([
  [ORG_A, USER_A, "No keys yet."],
  [ORG_B, USER_B, "lr_test_bbbbbbbb…"],
])("the key limit sentence (org %s)", (orgId, userId, loaded) => {
  it("API keys page", async () => {
    render(<ApiKeys api={atLimit(orgId)} />);
    await screen.findByText(loaded);
    fireEvent.change(screen.getByLabelText("Agent name"), { target: { value: "my-agent" } });
    fireEvent.click(screen.getByRole("button", { name: "Create key" }));
    expect(await alertText()).toBe(API_KEYS);
    expect(document.body.textContent).not.toMatch(/\d+ (live )?keys/);
  });

  it("install page", async () => {
    const copied: string[] = [];
    const copy = (text: string) => {
      copied.push(text);
      return Promise.resolve();
    };
    render(<Install api={atLimit(orgId)} endpoint="https://mcp.example.com/mcp" copy={copy} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy install prompt" }));
    expect(await alertText()).toBe(INSTALL);
    expect(copied).toHaveLength(0);
  });

  it("onboarding page", async () => {
    const fake = atLimit(orgId);
    const api = {
      createApiKey: (body: Parameters<typeof fake.createApiKey>[0]) => fake.createApiKey(body),
      listActions: () => Promise.resolve({ data: [], next_cursor: null }),
    };
    render(<Onboarding api={api} userId={userId} workspace="Sample workspace" pollMs={60000} />);
    fireEvent.click(screen.getByRole("button", { name: "Create the key for sample-agent" }));
    expect(await alertText()).toBe(ONBOARDING);
  });
});
