// Walk 13 (C5, levyrail-ops #4 8036766186): a new key's secret is shown once, so leaving the page
// while it is on screen asks first, and closing the tab does (W13-1); the chat limit's currency is
// not cut to three letters before it is checked (W13-2). Two organizations each.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiKeys, KEY_LEAVE_QUESTION } from "../src/ApiKeys.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { NotificationSettings } from "../src/NotificationSettings.js";
import type { NotificationsApi, NotificationSettingsInput } from "../src/notifications.js";
import { go } from "../src/router.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

describe.each([
  ["A", ORG_A],
  ["B", ORG_B],
])("a new key of org %s (W13-1)", (_name, org) => {
  async function showKey(confirmLeave: (q: string) => boolean) {
    const fake = createFakeAccountApi(twoAccounts(), { maxKeys: 5 });
    fake.signInAs(org);
    render(<ApiKeys api={fake} confirmLeave={confirmLeave} />);
    await screen.findByRole("button", { name: "Create key" });
    fireEvent.click(screen.getByRole("button", { name: "Create key" }));
    await screen.findByText(/Copy this key now/);
    // The leave guard is set by an effect of the render that shows the key; on a loaded runner the
    // text can be found before that effect has run, so let the pending effects finish first.
    await act(async () => {
      await Promise.resolve();
    });
  }

  it("a link asks first: staying keeps the page and the secret, leaving goes", async () => {
    const asked: string[] = [];
    let answer = false;
    await showKey((q) => {
      asked.push(q);
      return answer;
    });
    window.history.replaceState(null, "", "/settings/api-keys");
    act(() => {
      go("/overview");
    });
    expect(asked).toEqual([KEY_LEAVE_QUESTION]);
    expect(window.location.pathname).toBe("/settings/api-keys");
    expect(screen.getByText(/Copy this key now/)).toBeTruthy();
    answer = true;
    act(() => {
      go("/overview");
    });
    expect(window.location.pathname).toBe("/overview");
  });

  it("closing the tab asks, and after 'I have copied it' nothing asks", async () => {
    const asked: string[] = [];
    await showKey((q) => {
      asked.push(q);
      return true;
    });
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "I have copied it" }));
    const again = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(again);
    expect(again.defaultPrevented).toBe(false);
    window.history.replaceState(null, "", "/settings/api-keys");
    act(() => {
      go("/overview");
    });
    expect(asked).toEqual([]);
    expect(window.location.pathname).toBe("/overview");
  });
});

describe("the chat limit's currency (W13-2)", () => {
  it.each(["dollars", "EURO"])(
    "%j is refused with the three-letter sentence, never saved cut",
    async (word) => {
      const puts: NotificationSettingsInput[] = [];
      const api: NotificationsApi = {
        getNotificationSettings: () =>
          Promise.resolve({ chat_enabled: false, chat_ceiling: null, destinations: [] }),
        putNotificationSettings: (body: NotificationSettingsInput) => {
          puts.push(body);
          return Promise.resolve({ ...body, destinations: [] });
        },
        createEmailCheck: () => Promise.reject(new Error("not used")),
      };
      render(<NotificationSettings api={api} />);
      await screen.findByRole("button", { name: "Save" });
      fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "10" } });
      fireEvent.change(screen.getByLabelText("Currency"), { target: { value: word } });
      // The box takes what is typed (a paste of "dollars" is not cut to "DOL" and saved).
      expect(screen.getByLabelText("Currency").getAttribute("maxlength")).toBeNull();
      expect(screen.getByLabelText<HTMLInputElement>("Currency").value).toBe(word);
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toMatch(/three-letter currency code/);
      await waitFor(() => {
        expect(puts).toEqual([]);
      });
    },
  );
});
