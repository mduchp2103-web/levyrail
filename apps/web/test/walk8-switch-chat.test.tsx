// Walk 8 (C5, levyrail-ops #4 8030164820): the chat limit says what is wrong with a comma and puts
// the focus on the field to fix (W8-5); the kill switch's reason says it is required (W8-3); the
// workspace banner writes its time as UTC text (W8-4). Two organizations each.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeAccountApi } from "../src/fake-account.js";
import { NotificationSettings } from "../src/NotificationSettings.js";
import type {
  NotificationSettingsInput,
  NotificationsApi,
  NotificationSettings as Settings,
} from "../src/notifications.js";
import { UsageAndSwitch } from "../src/UsageAndSwitch.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(cleanup);

const settings = (): Settings => ({ chat_enabled: false, chat_ceiling: null, destinations: [] });
function chatApi(puts: NotificationSettingsInput[]): NotificationsApi {
  return {
    getNotificationSettings: () => Promise.resolve(settings()),
    putNotificationSettings: (body) => {
      puts.push(body);
      return Promise.resolve({ ...settings(), ...body, destinations: [] });
    },
    createEmailCheck: () => Promise.resolve({ expires_at: "2026-12-09T12:00:00Z" }),
  };
}
const type = (label: string, value: string) => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
};

describe("the chat limit (W8-5)", () => {
  it.each(["25,50", "1,5"])(
    "%j: says to use a point, keeps the focus on the amount, sends nothing",
    async (amount) => {
      const puts: NotificationSettingsInput[] = [];
      render(<NotificationSettings api={chatApi(puts)} />);
      await screen.findByRole("button", { name: "Save" });
      type("Amount", amount);
      type("Currency", "usd");
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toMatch(/^Use a point for decimals, such as 1\.5\. The chat limit/);
      await waitFor(() => {
        expect(document.activeElement).toBe(screen.getByLabelText("Amount"));
      });
      expect(puts).toEqual([]);
    },
  );

  it("a bad currency with a good amount puts the focus on the currency, with no comma hint", async () => {
    const puts: NotificationSettingsInput[] = [];
    render(<NotificationSettings api={chatApi(puts)} />);
    await screen.findByRole("button", { name: "Save" });
    type("Amount", "10");
    type("Currency", "EU");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/^The chat limit needs an amount/);
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByLabelText("Currency"));
    });
    expect(puts).toEqual([]);
  });
});

describe.each([
  ["A", ORG_A],
  ["B", ORG_B],
])("the kill switch of org %s (W8-3, W8-4)", (_name, org) => {
  const open = () => {
    const fake = createFakeAccountApi(twoAccounts());
    fake.signInAs(org);
    render(<UsageAndSwitch api={fake} />);
  };

  it("the reason says it is required, and the button waits for it", async () => {
    open();
    const reason = await screen.findByLabelText(/^Reason \(required, kept in the audit trail\)/);
    expect(reason.hasAttribute("required")).toBe(true);
    const stop = screen.getByRole<HTMLButtonElement>("button", {
      name: "Switch on: refuse new proposals and tokens",
    });
    expect(stop.getAttribute("aria-disabled")).toBe("true");
  });

  it("the banner writes the time as UTC text, not as the raw instant", async () => {
    open();
    fireEvent.change(await screen.findByLabelText(/^Reason/), { target: { value: "test" } });
    fireEvent.click(
      screen.getByRole("button", { name: "Switch on: refuse new proposals and tokens" }),
    );
    const banner = await screen.findByTestId("org-switch");
    await waitFor(() => {
      expect(banner.textContent).toMatch(
        /^Workspace switch ON since \d{1,2} [A-Z][a-z]{2} \d{4}, \d\d:\d\d UTC:/,
      );
    });
    expect(banner.textContent).not.toMatch(/\d{4}-\d\d-\d\dT/);
  });
});
