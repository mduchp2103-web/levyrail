import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiKeys } from "../src/ApiKeys.js";
import { ApiProblem } from "../src/api.js";
import { BrandingSettings } from "../src/BrandingSettings.js";
import type { BrandingApi, ReportBranding } from "../src/branding.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { NotificationSettings } from "../src/NotificationSettings.js";
import type { NotificationSettings as Settings, NotificationsApi } from "../src/notifications.js";
import { WalletLimits } from "../src/WalletLimits.js";
import type { WalletAsset, WalletsApi } from "../src/wallets.js";
import { twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B } from "./fixtures.js";
import { button, drop, focused } from "./keyboard-helpers.js";

/**
 * Keyboard focus on the paths the first series did not walk: a refused or unanswered save takes
 * the focus like a saved one, a second save after it does too, and an answer never takes the focus
 * from a person who moved it elsewhere while the request was in flight (refocus only when lost).
 */
afterEach(cleanup);
beforeEach(() => {
  window.localStorage.clear();
});

/** A request the test answers when it wants. */
function deferred<T>() {
  const d = {} as { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
  d.promise = new Promise<T>((res, rej) => Object.assign(d, { resolve: res, reject: rej }));
  return d;
}
/** A control outside the screen, where a keyboard user can go while a request is in flight. */
const Elsewhere = () => <button type="button">Elsewhere</button>;

const WORKSPACES = [
  ["A", "Agency A"],
  ["B", "Agency B"],
] as const;

describe.each(WORKSPACES)("report branding (workspace %s)", (_ws, name) => {
  function show(answers: (() => Promise<void>)[]) {
    let row: ReportBranding | null = null;
    const api: BrandingApi = {
      getReportBranding: () => Promise.resolve(row),
      setReportBranding: async (b) => {
        await (answers.shift() ?? (() => Promise.resolve()))();
        row = { ...b, updated_at: "2026-12-09T05:00:00Z" };
        return row;
      },
    };
    render(
      <>
        <Elsewhere />
        <BrandingSettings api={api} />
      </>,
    );
  }
  async function submit() {
    const save = await screen.findByRole("button", { name: "Save the branding" });
    fireEvent.change(screen.getByLabelText("Name your client sees"), { target: { value: name } });
    save.focus();
    fireEvent.submit(save);
    drop();
  }

  it("a refusal takes the focus, and a second save's answer takes it again", async () => {
    show([() => Promise.reject(new ApiProblem({ status: 409, code: "conflict" }))]);
    await submit();
    const refused = await screen.findByText(/^Not saved \(conflict\)/);
    await waitFor(() => {
      expect(focused()).toBe(refused);
    });
    await submit();
    const saved = await screen.findByText(/^Saved\./);
    await waitFor(() => {
      expect(focused()).toBe(saved);
    });
  });

  it("no answer (network): the sentence that says so takes the focus", async () => {
    show([() => Promise.reject(new TypeError("network"))]);
    await submit();
    const said = await screen.findByText(/^No clear answer arrived/);
    await waitFor(() => {
      expect(focused()).toBe(said);
    });
  });

  it("a person who moved on keeps the focus when the answer comes", async () => {
    const answer = deferred<undefined>();
    show([() => answer.promise]);
    await submit();
    const elsewhere = button("Elsewhere");
    elsewhere.focus();
    answer.resolve(undefined);
    await screen.findByText(/^Saved\./);
    expect(focused()).toBe(elsewhere);
  });
});

describe.each(WORKSPACES)("wallet limits (workspace %s)", (ws) => {
  const TOKEN: WalletAsset = {
    network: "eip155:84532",
    asset: `0x${"7".repeat(40)}`,
    symbol: "TUSD",
    decimals: 6,
    testnet: true,
  };
  const wallet = `0x${(ws === "A" ? "a" : "b").repeat(40)}`;
  function show(set: WalletsApi["setWalletLimit"]) {
    const api: WalletsApi = {
      listWalletLimits: () => Promise.resolve({ data: [], more: false, assets: [TOKEN] }),
      setWalletLimit: set,
    };
    render(
      <>
        <Elsewhere />
        <WalletLimits api={api} />
      </>,
    );
  }
  async function submit() {
    const form = await screen.findByRole("group", { name: "Set a wallet's limits" });
    fireEvent.change(within(form).getByLabelText("Wallet address"), { target: { value: wallet } });
    fireEvent.change(within(form).getByLabelText("Per payment, in TUSD"), {
      target: { value: "1" },
    });
    const save = within(form).getByRole("button", { name: "Save these limits" });
    save.focus();
    fireEvent.click(save);
    drop();
  }
  const ok = (body: Parameters<WalletsApi["setWalletLimit"]>[0]) =>
    Promise.resolve({
      ...body,
      totals: { held_today: "0", spent_today: "0", held_this_month: "0", spent_this_month: "0" },
      updated_at: "2026-12-09T10:00:00Z",
      version: 1,
    });

  it("a refusal takes the focus, and a second save's answer takes it again", async () => {
    let calls = 0;
    show((body) =>
      ++calls === 1
        ? Promise.reject(new ApiProblem({ status: 429, code: "rate_limited" }))
        : ok(body),
    );
    await submit();
    const refused = await screen.findByText(/^Not saved: too many requests/);
    await waitFor(() => {
      expect(focused()).toBe(refused);
    });
    await submit();
    const saved = await screen.findByText("Saved.");
    await waitFor(() => {
      expect(focused()).toBe(saved);
    });
    expect(calls).toBe(2);
  });

  it("a person who moved on keeps the focus when the answer comes", async () => {
    const answer = deferred<undefined>();
    show(async (body) => {
      await answer.promise;
      return ok(body);
    });
    await submit();
    const elsewhere = button("Elsewhere");
    elsewhere.focus();
    answer.resolve(undefined);
    await screen.findByText("Saved.");
    expect(focused()).toBe(elsewhere);
  });
});

describe.each([ORG_A, ORG_B])("API keys (%s)", (orgId) => {
  it("a person who moved on keeps the focus when the new key appears", async () => {
    const fake = createFakeAccountApi(twoAccounts(), { maxKeys: 5 });
    fake.signInAs(orgId);
    const answer = deferred<undefined>();
    const api = {
      ...fake,
      createApiKey: async (b: Parameters<typeof fake.createApiKey>[0]) => {
        await answer.promise;
        return fake.createApiKey(b);
      },
    };
    render(
      <>
        <Elsewhere />
        <ApiKeys api={api} />
      </>,
    );
    await waitFor(() => {
      expect(button("Create key")).toHaveProperty("disabled", false);
    });
    button("Create key").focus();
    fireEvent.click(button("Create key"));
    const elsewhere = button("Elsewhere");
    elsewhere.focus();
    answer.resolve(undefined);
    await screen.findByTestId("new-key");
    expect(focused()).toBe(elsewhere);
  });
});

describe.each(WORKSPACES)("notification settings (workspace %s)", (ws) => {
  const START: Settings = {
    chat_enabled: false,
    chat_ceiling: null,
    destinations: [
      {
        id: "00000000-0000-4000-8000-000000000001",
        channel: "email",
        destination: `ops@${ws.toLowerCase()}.example`,
        events: ["kill_switch_on"],
        enabled: true,
      },
    ],
  };
  function show(put: NotificationsApi["putNotificationSettings"]) {
    const api: NotificationsApi = {
      getNotificationSettings: () => Promise.resolve(structuredClone(START)),
      putNotificationSettings: put,
      createEmailCheck: () => Promise.reject(new Error("not in this test")),
    };
    render(
      <>
        <Elsewhere />
        <NotificationSettings api={api} />
      </>,
    );
  }
  async function submit() {
    const save = await screen.findByRole<HTMLButtonElement>("button", { name: "Save" });
    save.focus();
    fireEvent.submit(save.form ?? save);
    drop();
  }

  it("a refusal takes the focus, and a second save's answer takes it again", async () => {
    let calls = 0;
    show((body) =>
      ++calls === 1
        ? Promise.reject(new ApiProblem({ status: 403, code: "forbidden" }))
        : Promise.resolve({
            ...body,
            destinations: body.destinations.map((d, i) => ({ id: `id-${String(i)}`, ...d })),
          }),
    );
    await submit();
    const refused = await screen.findByText("Not saved (forbidden). Nothing was changed.");
    expect(focused()).toBe(refused);
    await submit();
    const saved = await screen.findByText("Saved.");
    expect(focused()).toBe(saved);
  });

  it("a person who moved on keeps the focus when a refusal comes", async () => {
    const answer = deferred<Settings>();
    show(() => answer.promise);
    await submit();
    const elsewhere = button("Elsewhere");
    elsewhere.focus();
    answer.reject(new ApiProblem({ status: 409, code: "conflict" }));
    await screen.findByText("Not saved (conflict). Nothing was changed.");
    expect(focused()).toBe(elsewhere);
  });

  it("a person who moved on keeps the focus when no answer comes", async () => {
    const answer = deferred<Settings>();
    show(() => answer.promise);
    await submit();
    const elsewhere = button("Elsewhere");
    elsewhere.focus();
    answer.reject(new TypeError("network"));
    await screen.findByText(/^No clear answer arrived/);
    expect(focused()).toBe(elsewhere);
  });
});
