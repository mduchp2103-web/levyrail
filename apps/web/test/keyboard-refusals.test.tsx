import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiKeys } from "../src/ApiKeys.js";
import { ApiProblem } from "../src/api.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { UsageAndSwitch } from "../src/UsageAndSwitch.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";
import { button, drop, focused, press } from "./keyboard-helpers.js";

/**
 * A refused or unanswered request: the focus lands on the message that says so, like every other
 * screen, not on the page title (WCAG 2.4.3, 3.3.1).
 */
afterEach(cleanup);
beforeEach(() => {
  window.localStorage.clear();
});

describe("refusals take the focus", () => {
  it.each([ORG_A, ORG_B])("a refused new key (%s): the reason takes the focus", async (orgId) => {
    const fake = createFakeAccountApi(twoAccounts());
    fake.signInAs(orgId);
    let refuse = () => {};
    const api = {
      ...fake,
      createApiKey: () =>
        new Promise<never>((_, reject) => {
          refuse = () => {
            reject(new ApiProblem({ status: 409, code: "key_limit_reached" }));
          };
        }),
    };
    render(<ApiKeys api={api} />);
    await screen.findByRole("heading", { name: "API keys" });
    await waitFor(() => {
      expect(button("Create key")).toHaveProperty("disabled", false);
    });
    press(button("Create key"));
    await waitFor(() => {
      expect(button("Create key")).toHaveProperty("disabled", true);
    });
    drop(); // a real browser drops the focus of the disabled button
    refuse();
    const said = await screen.findByText(/maximum number of live keys/);
    await waitFor(() => {
      expect(focused()).toBe(said);
    });
  });

  it.each([ORG_A, ORG_B])(
    "a refused kill switch (%s): the reason takes the focus",
    async (orgId) => {
      const fake = createFakeAccountApi(twoAccounts());
      fake.signInAs(orgId);
      const api = {
        ...fake,
        setKillSwitch: () => Promise.reject(new ApiProblem({ status: 403, code: "forbidden" })),
      };
      render(<UsageAndSwitch api={api} />);
      await screen.findByTestId("org-switch");
      fireEvent.change(screen.getByLabelText(/^Reason/), { target: { value: "test" } });
      const on = button("Switch on: refuse new proposals and tokens");
      on.focus();
      fireEvent.submit(on);
      on.blur(); // a real browser drops the focus of the form hidden while saving
      const said = await screen.findByText(/forbidden/);
      await waitFor(() => {
        expect(focused()).toBe(said);
      });
    },
  );
});
