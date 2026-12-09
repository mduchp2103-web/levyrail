import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BrandingSettings } from "../src/BrandingSettings.js";
import type { BrandingApi, ReportBranding } from "../src/branding.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { NotificationSettings } from "../src/NotificationSettings.js";
import type { NotificationSettings as Settings, NotificationsApi } from "../src/notifications.js";
import { Onboarding } from "../src/Onboarding.js";
import { WalletLimits } from "../src/WalletLimits.js";
import type { WalletAsset, WalletLimitList, WalletsApi } from "../src/wallets.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, USER_A } from "./fixtures.js";
import { button, drop, focused, press } from "./keyboard-helpers.js";

/**
 * Keyboard-only flows (WCAG 2.4.3 focus order, 4.1.3 status messages): after a control that had the
 * focus goes away or is disabled, the focus lands on what says what happened, never on <body>.
 */
afterEach(cleanup);
beforeEach(() => {
  window.localStorage.clear();
});

describe("get started by keyboard", () => {
  it("the key step's heading takes the focus when the key appears and when it is put away", async () => {
    const account = createFakeAccountApi(twoAccounts());
    account.signInAs(ORG_A);
    const api = {
      listActions: () => Promise.resolve({ data: [], next_cursor: null }),
      createApiKey: (body: Parameters<typeof account.createApiKey>[0]) =>
        account.createApiKey(body),
    };
    render(<Onboarding api={api} userId={USER_A} workspace="W" pollMs={60_000} />);
    press(button("Create the key for sample-agent"));
    await screen.findByTestId("new-key");
    const heading = screen.getByRole("heading", { name: "Create an agent key" });
    expect(focused()).toBe(heading);
    press(button("I have copied it"));
    expect(focused()).toBe(heading);
  });
});

describe("notification settings by keyboard", () => {
  const START: Settings = {
    chat_enabled: false,
    chat_ceiling: null,
    destinations: [
      {
        id: "00000000-0000-4000-8000-000000000001",
        channel: "email",
        destination: "ops@a.example",
        events: ["kill_switch_on"],
        enabled: true,
      },
    ],
  };
  function notificationsApi(): NotificationsApi {
    let settings = structuredClone(START);
    return {
      getNotificationSettings: () => Promise.resolve(structuredClone(settings)),
      putNotificationSettings: (body) => {
        settings = {
          ...body,
          destinations: body.destinations.map((d, i) => ({ id: `id-${String(i)}`, ...d })),
        };
        return Promise.resolve(structuredClone(settings));
      },
      createEmailCheck: () => Promise.resolve({ expires_at: "2026-12-09T12:00:00Z" }),
    };
  }
  const alertsHeading = () => screen.getByRole("heading", { name: "Where alerts go" });

  it("removing a destination or adding an address: the list's heading takes the focus", async () => {
    render(<NotificationSettings api={notificationsApi()} />);
    press(await screen.findByRole("button", { name: "Remove ops@a.example" }));
    expect(focused()).toBe(alertsHeading());
    fireEvent.change(screen.getByLabelText("Address"), { target: { value: "new@a.example" } });
    press(button("Add as destination"));
    expect(focused()).toBe(alertsHeading());
  });

  it("a save: the answer takes the focus the disabled Save button lost", async () => {
    render(<NotificationSettings api={notificationsApi()} />);
    const save = await screen.findByRole<HTMLButtonElement>("button", { name: "Save" });
    save.focus();
    fireEvent.submit(save.form ?? save);
    drop();
    const saved = await screen.findByText("Saved.");
    expect(focused()).toBe(saved);
  });
});

describe("saves elsewhere by keyboard: the answer takes the focus", () => {
  it("wallet limits: the form is replaced after a save", async () => {
    const TOKEN: WalletAsset = {
      network: "eip155:84532",
      asset: `0x${"7".repeat(40)}`,
      symbol: "TUSD",
      decimals: 6,
      testnet: true,
    };
    const list: WalletLimitList = { data: [], more: false, assets: [TOKEN] };
    const api: WalletsApi = {
      listWalletLimits: () => Promise.resolve(structuredClone(list)),
      setWalletLimit: (body) =>
        Promise.resolve({
          ...body,
          totals: {
            held_today: "0",
            spent_today: "0",
            held_this_month: "0",
            spent_this_month: "0",
          },
          updated_at: "2026-12-09T10:00:00Z",
          version: 1,
        }),
    };
    render(<WalletLimits api={api} />);
    const form = await screen.findByRole("group", { name: "Set a wallet's limits" });
    fireEvent.change(within(form).getByLabelText("Wallet address"), {
      target: { value: `0x${"a".repeat(40)}` },
    });
    fireEvent.change(within(form).getByLabelText("Per payment, in TUSD"), {
      target: { value: "1" },
    });
    press(within(form).getByRole("button", { name: "Save these limits" }));
    const saved = await screen.findByText("Saved.");
    await waitFor(() => {
      expect(focused()).toBe(saved);
    });
  });

  it("report branding: the form is disabled while the save is in flight", async () => {
    let row: ReportBranding | null = null;
    const api: BrandingApi = {
      getReportBranding: () => Promise.resolve(row),
      setReportBranding: (b) => {
        row = { ...b, updated_at: "2026-12-09T05:00:00Z" };
        return Promise.resolve(row);
      },
    };
    render(<BrandingSettings api={api} />);
    const save = await screen.findByRole("button", { name: "Save the branding" });
    fireEvent.change(screen.getByLabelText("Name your client sees"), {
      target: { value: "Agency" },
    });
    save.focus();
    fireEvent.submit(save);
    drop();
    const said = await screen.findByText(/^Saved\./);
    await waitFor(() => {
      expect(focused()).toBe(said);
    });
  });
});
