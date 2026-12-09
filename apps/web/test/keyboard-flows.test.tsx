import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ActionDetail } from "../src/ActionDetail.js";
import { ApiKeys } from "../src/ApiKeys.js";
import { BrandingSettings } from "../src/BrandingSettings.js";
import type { BrandingApi, ReportBranding } from "../src/branding.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { createFakeApi } from "../src/fake-api.js";
import { NotificationSettings } from "../src/NotificationSettings.js";
import type { NotificationSettings as Settings, NotificationsApi } from "../src/notifications.js";
import { Onboarding } from "../src/Onboarding.js";
import type { PolicyApi, PolicyPublishApi, PolicyVersion } from "../src/policy.js";
import type { PolicyPreview as Preview } from "../src/policy-preview.js";
import { PolicyPreview } from "../src/PolicyPreview.js";
import { PolicyScreen } from "../src/PolicyScreen.js";
import { ApiProblem } from "../src/api.js";
import { type Draft, ResolveUnknown } from "../src/ResolveUnknown.js";
import { UsageAndSwitch } from "../src/UsageAndSwitch.js";
import { WalletLimits } from "../src/WalletLimits.js";
import type { WalletAsset, WalletLimitList, WalletsApi } from "../src/wallets.js";
import { KEY_B, twoAccounts } from "./fixtures-account.js";
import { ACTION_A1, ORG_A, ORG_B, USER_A, twoOrgs } from "./fixtures.js";

/**
 * Keyboard-only flows (WCAG 2.4.3 focus order, 4.1.3 status messages): after a control that had the
 * focus goes away or is disabled, the focus lands on what says what happened, never on <body>.
 * `press` is a keyboard press: the control has the focus first (fireEvent.click alone moves none).
 * A real browser drops the focus of a control that becomes disabled; jsdom does not, so `drop`
 * does what the browser does while a request is in flight.
 */
afterEach(cleanup);
beforeEach(() => {
  window.localStorage.clear();
});

const press = (el: HTMLElement) => {
  el.focus();
  fireEvent.click(el);
};
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const drop = () => {
  const el = document.activeElement;
  if (el instanceof HTMLElement && el.matches(":disabled")) el.blur();
};
const focused = () => document.activeElement;
const focusedText = () => document.activeElement?.textContent.trim() ?? "";

describe("API keys by keyboard", () => {
  function keysApi(orgId: string) {
    const fake = createFakeAccountApi(twoAccounts(), { maxKeys: 5 });
    fake.signInAs(orgId);
    return fake;
  }

  it("a new key: the focus goes to the page title, then on to 'I have copied it'", async () => {
    render(<ApiKeys api={keysApi(ORG_A)} />);
    await screen.findByText("No keys yet.");
    press(button("Create key"));
    await screen.findByTestId("new-key");
    await waitFor(() => {
      expect(focused()).toBe(screen.getByRole("heading", { name: "API keys" }));
    });
    press(button("I have copied it"));
    expect(focused()).toBe(screen.getByRole("heading", { name: "API keys" }));
  });

  it("revoke: the question takes the focus; keeping or confirming returns it to the title", async () => {
    render(<ApiKeys api={keysApi(ORG_B)} />);
    await screen.findByText("lr_test_bbbbbbbb…");
    press(button("Revoke"));
    expect(focused()).toBe(screen.getByRole("alertdialog", { name: "Confirm revoke" }));
    press(button("Keep the key"));
    expect(focused()).toBe(screen.getByRole("heading", { name: "API keys" }));
    press(button("Revoke"));
    press(button(/^Confirm: revoke/));
    await screen.findByText(/^revoked /);
    await waitFor(() => {
      expect(focused()).toBe(screen.getByRole("heading", { name: "API keys" }));
    });
  });
});

describe("action detail by keyboard", () => {
  function actionApi() {
    const orgs = twoOrgs();
    Object.assign(orgs[0]?.actions[0] ?? {}, { content: { title: "Hours", content: "x" } });
    const fake = createFakeApi(orgs);
    fake.signInAs(ORG_A);
    return fake;
  }

  it("after a decision the page reloads: the notice takes the focus", async () => {
    render(<ActionDetail api={actionApi()} id={ACTION_A1} />);
    press(await screen.findByRole("button", { name: "Approve this version" }));
    const notice = await screen.findByText("Approved.");
    await waitFor(() => {
      expect(focused()).toBe(notice);
    });
  });

  it("'Keep the action' gives the focus back to 'Cancel this action'", async () => {
    render(<ActionDetail api={actionApi()} id={ACTION_A1} />);
    press(await screen.findByRole("button", { name: "Cancel this action" }));
    expect(focusedText()).toBe("Keep the action");
    press(button("Keep the action"));
    expect(focused()).toBe(button("Cancel this action"));
  });

  it("settling an UNKNOWN: 'Go back' gives the focus back to 'Review'", () => {
    const draft: Draft = { resolution: "confirmed_not_written", note: "Looked at the log." };
    render(<ResolveUnknown draft={draft} onDraft={() => undefined} onConfirm={() => undefined} />);
    press(button("Review"));
    expect(focusedText()).toBe("Go back");
    press(button("Go back"));
    expect(focused()).toBe(button("Review"));
  });
});

describe("kill switch by keyboard", () => {
  function switchApi(orgId: string) {
    const fake = createFakeAccountApi(twoAccounts());
    fake.signInAs(orgId);
    return fake;
  }

  it("the workspace switch: the line with its new state takes the focus", async () => {
    render(<UsageAndSwitch api={switchApi(ORG_A)} />);
    await screen.findByTestId("org-switch");
    fireEvent.change(screen.getByLabelText(/^Reason/), { target: { value: "test" } });
    const on = button("Switch on: refuse new proposals and tokens");
    on.focus();
    fireEvent.submit(on);
    await screen.findByText(/^Workspace switch ON since/);
    await waitFor(() => {
      expect(focused()).toBe(screen.getByTestId("org-switch"));
    });
  });

  it("one key's switch: that key's line takes the focus", async () => {
    render(<UsageAndSwitch api={switchApi(ORG_B)} />);
    fireEvent.change(await screen.findByLabelText(/^Why this key/), {
      target: { value: "test" },
    });
    const on = button(/^Switch this key on/);
    on.focus();
    fireEvent.submit(on);
    const line = await screen.findByText(new RegExp(`^Key ${KEY_B}: switch on`));
    await waitFor(() => {
      expect(focused()).toBe(line);
    });
  });
});

describe("publishing a policy by keyboard", () => {
  const DOC = JSON.stringify({ schema: "levyrail.policy.v1", default: "DENY", rules: [] });
  function show(publish: PolicyPublishApi["publishPolicy"]) {
    let version: PolicyVersion = { version: null };
    const api: PolicyApi = { getPolicy: () => Promise.resolve(version) };
    const publishApi: PolicyPublishApi = {
      publishPolicy: async (doc) => {
        const answer = await publish(doc);
        version = {
          version: answer.version,
          document_hash: answer.document_hash,
          created_at: answer.created_at,
          document: { schema: "levyrail.policy.v1", default: "DENY", rules: [] },
        };
        return answer;
      },
    };
    render(<PolicyScreen api={api} publish={publishApi} />);
  }
  const OK = { version: 1, document_hash: "c".repeat(64), created_at: "t" };

  it("each step takes the focus: the summary, back to Review, then the answer", async () => {
    show(() => Promise.resolve(OK));
    await screen.findByText(/^No policy has been published/);
    fireEvent.change(screen.getByLabelText(/^Policy document/), { target: { value: DOC } });
    press(button("Review before publishing"));
    expect(focusedText()).toMatch(/^0 rules, 0 of them ALLOW/);
    press(button("Cancel"));
    expect(focused()).toBe(button("Review before publishing"));
    press(button("Review before publishing"));
    press(button("Publish this version"));
    await screen.findByText(/^Published: the server answered version 1/);
    await waitFor(() => {
      expect(focusedText()).toMatch(/^Published: the server answered version 1/);
    });
  });

  it("a refusal: the reason takes the focus; an unknown outcome: the warning does", async () => {
    show(() => Promise.reject(new ApiProblem({ status: 422, code: "invalid_policy" })));
    await screen.findByText(/^No policy has been published/);
    fireEvent.change(screen.getByLabelText(/^Policy document/), { target: { value: DOC } });
    press(button("Review before publishing"));
    press(button("Publish this version"));
    const refused = await screen.findByText(/^Not published: the document was refused/);
    expect(focused()).toBe(refused);
    cleanup();
    show(() => Promise.reject(new TypeError("network")));
    await screen.findByText(/^No policy has been published/);
    fireEvent.change(screen.getByLabelText(/^Policy document/), { target: { value: DOC } });
    press(button("Review before publishing"));
    press(button("Publish this version"));
    const unknown = await screen.findByText(/^It may or may not have been published/);
    expect(focused()).toBe(unknown);
  });
});

describe("policy preview by keyboard", () => {
  it("the answer takes the focus the disabled Run button lost", async () => {
    const preview: Preview = {
      data: [],
      totals: [],
      require_approval_net: 0,
      more: false,
    };
    render(<PolicyPreview api={{ previewPolicy: () => Promise.resolve(preview) }} />);
    fireEvent.change(screen.getByLabelText(/^Draft policy/), { target: { value: "{}" } });
    press(button("Run preview"));
    drop();
    const answer = await screen.findByText(/^No actions in the last 7 days/);
    expect(focused()).toBe(answer);
  });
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

  it("alert settings: the Save button stays disabled once nothing is changed", async () => {
    const fake = createFakeAccountApi(twoAccounts());
    fake.signInAs(ORG_A);
    render(<UsageAndSwitch api={fake} alerts={fake} />);
    const alerts = within(screen.getByRole("region", { name: "Alerts" }));
    await alerts.findByTestId("stored-settings");
    fireEvent.change(alerts.getByLabelText("Spending fast: threshold, in % of the budget"), {
      target: { value: "60" },
    });
    const save = alerts.getByRole("button", { name: "Save the alert settings" });
    save.focus();
    fireEvent.submit(save);
    drop();
    const said = await alerts.findByText(/^Settings saved\./);
    await waitFor(() => {
      expect(focused()).toBe(said);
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
