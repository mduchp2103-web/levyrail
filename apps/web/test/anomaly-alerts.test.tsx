import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AnomalyAlert,
  type AnomalySettings,
  parseThreshold,
  type SetAnomalySettings,
} from "../src/anomaly.js";
import { ApiProblem, RequestTimeout } from "../src/api.js";
import {
  createFakeAccountApi,
  type FakeAccount,
  type FakeAccountApi,
} from "../src/fake-account.js";
import type { ApiKey, KillSwitchStatus } from "../src/planned-account.js";
import { UsageAndSwitch } from "../src/UsageAndSwitch.js";
import { ORG_A, ORG_B, USER_A, USER_B } from "./fixtures.js";

afterEach(cleanup);

const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const KEY_A1 = id(0xa1);
const KEY_A2 = id(0xa2);
const KEY_B1 = id(0xb1);
const KEY_B2 = id(0xb2);
const KEY_GONE = id(0xa9);
const key = (k: string, prefix: string, agent: string | null, revoked = false): ApiKey => ({
  id: k,
  prefix,
  kind: agent === null ? "human" : "agent",
  ...(agent === null ? { user: { id: USER_A, display_name: "Anna" } } : { agent_name: agent }),
  scopes: ["actions:read"],
  created_at: "2026-11-30T00:00:00Z",
  revoked_at: revoked ? "2026-12-01T00:00:00Z" : null,
});
const WINDOW = {
  recorded_at: "2026-12-01T09:40:00Z",
  window_start: "2026-12-01T09:00:00Z",
  window_end: "2026-12-01T09:37:00Z",
};
const alert = (n: number, over: Partial<AnomalyAlert>): AnomalyAlert => ({
  id: id(0x1000 + n),
  rule: "failure_burst",
  ...WINDOW,
  observed: 6,
  threshold: 5,
  api_key_id: null,
  budget: null,
  spend: null,
  kill_switch: null,
  ...over,
});
const BURST_A = alert(1, {
  api_key_id: KEY_A1,
  kill_switch: { scope: "api_key", api_key_id: KEY_A1 },
});
const SPEND_A = alert(2, {
  rule: "spend_rate",
  observed: 0,
  threshold: 50,
  budget: { budget_id: id(0xbd), currency: "EUR" },
  spend: { observed_micros: "9007199254740993000001", limit_micros: "18014398509481986000000" },
});
const OVERAGE_A = alert(3, {
  rule: "overage",
  observed: 1,
  threshold: 1,
  budget: { budget_id: id(0xbd), currency: "EUR" },
});
const B_ALERT = alert(9, {
  api_key_id: KEY_B1,
  observed: 77,
  kill_switch: { scope: "api_key", api_key_id: KEY_B1 },
});

function accounts(alertsA: readonly AnomalyAlert[] = [BURST_A, SPEND_A, OVERAGE_A]): FakeAccount[] {
  return [
    {
      orgId: ORG_A,
      user: { id: USER_A, display_name: "Anna" },
      keys: [
        key(KEY_A1, "lr_test_aaaaaaa1", "writer"),
        key(KEY_A2, "lr_test_aaaaaaa2", null, true),
      ],
      dailyLimit: 100,
      usedToday: 3,
      alerts: alertsA,
    },
    {
      orgId: ORG_B,
      user: { id: USER_B, display_name: "Ben" },
      keys: [key(KEY_B1, "lr_test_bbbbbbb1", "bee"), key(KEY_B2, "lr_test_bbbbbbb2", "bee2")],
      dailyLimit: 5,
      usedToday: 1,
      alerts: [B_ALERT],
    },
  ];
}

function setup(
  orgId = ORG_A,
  seed = accounts(),
  change: (api: FakeAccountApi) => Partial<FakeAccountApi> = () => ({}),
) {
  const fake = createFakeAccountApi(seed);
  fake.signInAs(orgId);
  const sent: SetAnomalySettings[] = [];
  const switchCalls: unknown[] = [];
  const base: FakeAccountApi = {
    ...fake,
    setAnomalySettings: (body) => {
      sent.push(body);
      return fake.setAnomalySettings(body);
    },
    setKillSwitch: (body) => {
      switchCalls.push(body);
      return fake.setKillSwitch(body);
    },
  };
  const api = { ...base, ...change(base) };
  return { fake, api, sent, switchCalls };
}
// The alerts are shown once the page's first reads have answered (no layout shift): wait for them.
const show = async (api: FakeAccountApi) => {
  const shown = render(<UsageAndSwitch api={api} alerts={api} />);
  await screen.findByRole("region", { name: "Alerts" });
  return shown;
};
const section = () => within(screen.getByRole("region", { name: "Alerts" }));
const list = async () => within(await section().findByRole("list", { name: "Alert list" }));
const items = async () => (await list()).getAllByRole("listitem").map((li) => li.textContent);
const settingsForm = async () => {
  await section().findByTestId("stored-settings");
  return section();
};
const type = (label: string, value: string) => {
  fireEvent.change(section().getByLabelText(label), { target: { value } });
};
const SPEND = "Spending fast: threshold, in % of the budget";
const BURST = "Many failures: threshold, a count of failures";
const SAVE = "Save the alert settings";
const saveButton = () => section().getByRole<HTMLButtonElement>("button", { name: SAVE });
const BANNED =
  /all clear|\bsafe\b|\bnormal\b|no anomalies|nothing was stopped|\bAI\b|detected behaviou?r|risk score/i;

describe("alert list (LEV-019 web spec §5.1–5.5)", () => {
  it("shows the signed-in org's alerts only, with key labels from its own key list", async () => {
    await show(setup(ORG_A).api);
    const rows = await items();
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain("Many failures");
    expect(rows[0]).toContain("Key lr_test_aaaaaaa1 (writer)");
    const text = section().getByRole("list", { name: "Alert list" }).textContent;
    expect(text).not.toContain(KEY_B1);
    expect(text).not.toContain("77");
    cleanup();
    await show(setup(ORG_B).api);
    const b = await items();
    expect(b).toHaveLength(1);
    expect(b[0]).toContain("Key lr_test_bbbbbbb1 (bee)");
    expect(b[0]).not.toContain(KEY_A1);
  });

  it("prints the raw key id for a key not in the list, and when the key list failed", async () => {
    await show(setup(ORG_A, accounts([alert(1, { api_key_id: KEY_GONE })])).api);
    expect((await items())[0]).toContain(`Key ${KEY_GONE}`);
    cleanup();
    const { api } = setup(ORG_A, accounts([BURST_A]), () => ({
      listApiKeys: () => Promise.reject(new TypeError("down")),
    }));
    await show(api);
    const row = (await items())[0];
    expect(row).toContain(`Key ${KEY_A1}`);
    expect(row).not.toContain("writer");
  });

  it("writes spend_rate money exactly from micro-units, with currency and stored threshold", async () => {
    await show(setup().api);
    const row = (await items())[1] ?? "";
    expect(row).toContain("Spending fast: Budget in EUR.");
    expect(row).toContain("Observed 9007199254740993.000001 EUR at 1 Dec 2026, 09:40 UTC");
    expect(row).toContain("limit 18014398509481986.00 EUR");
    expect(row).toContain("threshold 50 %");
    expect(row).not.toMatch(/\b49\.|\b50\.0|\b51\b/);
  });

  it("says when the currency is missing and prints rejected micros as sent", async () => {
    const odd = alert(1, {
      rule: "spend_rate",
      threshold: 50,
      budget: { budget_id: id(0xbd), currency: "" },
      spend: { observed_micros: "12.5", limit_micros: "abc" },
    });
    await show(setup(ORG_A, accounts([odd, alert(2, { rule: "spend_rate", budget: null })])).api);
    const [first, second] = await items();
    expect(first).toContain("Budget in currency not reported");
    expect(first).toContain("Observed 12.5 currency not reported");
    expect(first).toContain("limit abc currency not reported");
    expect(second).toContain("Budget in currency not reported");
    expect(second).toContain("Observed not reported");
  });

  it("failure_burst shows its counts and the stored window, never a fixed '15 minutes'", async () => {
    await show(setup().api);
    const row = (await items())[0] ?? "";
    expect(row).toContain(
      "Observed 6 failed actions at 1 Dec 2026, 09:40 UTC, threshold 5, window 1 Dec 2026, 09:00 UTC to 1 Dec 2026, 09:37 UTC.",
    );
    expect(row).not.toMatch(/15 minutes/);
  });

  it("gives one outcome sentence per case and never 'nothing was stopped'", async () => {
    const orgStopped = alert(4, {
      kill_switch: { scope: "org", api_key_id: null },
      rule: "spend_rate",
    });
    const plain = alert(5, { api_key_id: KEY_A1 });
    const { api } = setup(ORG_A, accounts([BURST_A, OVERAGE_A, orgStopped, plain]));
    await api.setKillSwitch({ scope: "org", state: "on", reason: "a person stopped it" });
    await show(api);
    const [burst, overage, org, none] = await items();
    expect(burst).toContain("Levyrail turned a kill switch on for key lr_test_aaaaaaa1 (writer).");
    expect(burst).toContain("Only a person turns it off");
    expect(overage).toContain(
      "When this alert was recorded, the budget was blocked by the ledger because an operation cost more than its hold. See Budget for the budget now. No switch was turned on.",
    );
    expect(org).toContain("Levyrail turned a kill switch on for this workspace.");
    expect(none).toContain("This alert did not turn a switch on. See the switch status above.");
    expect(screen.getByRole("region", { name: "Alerts" }).textContent).not.toMatch(BANNED);
  });

  it("with no alerts says 'No alerts in the list' and nothing reassuring, all rules on or one off", async () => {
    const { api } = setup(ORG_A, accounts([]));
    await show(api);
    await section().findByText("No alerts in the list.");
    await settingsForm();
    expect(screen.getByRole("region", { name: "Alerts" }).textContent).not.toMatch(BANNED);
    cleanup();
    await api.setAnomalySettings({
      spend_rate: { enabled: false, threshold: 50, auto_switch: "off" },
      failure_burst: { enabled: true, threshold: 5, auto_switch: "on" },
      overage: { enabled: true },
    });
    await show(api);
    await section().findByText("No alerts in the list.");
    await section().findByText("Rules that are off, so they give no alert: Spending fast.");
    expect(screen.getByRole("region", { name: "Alerts" }).textContent).not.toMatch(BANNED);
  });

  it("an alert list that failed is an error, never the empty text", async () => {
    const { api } = setup(ORG_A, accounts(), () => ({
      listAnomalyAlerts: () => Promise.reject(new TypeError("down")),
    }));
    await show(api);
    await section().findByText(/Could not load the alerts/);
    expect(section().queryByText("No alerts in the list.")).toBeNull();
  });

  it("prints an unknown rule and missing fields as sent or 'not reported', without crashing", async () => {
    const strange = {
      ...alert(1, { rule: "slow_drift", api_key_id: KEY_A2 }),
      observed: null,
      recorded_at: undefined,
    } as unknown as AnomalyAlert;
    await show(setup(ORG_A, accounts([strange])).api);
    const row = (await items())[0] ?? "";
    expect(row).toContain("slow_drift");
    expect(row).toContain("Key lr_test_aaaaaaa2 (human, revoked)");
    expect(row).toContain("Observed not reported at not reported");
  });

  it("shows 'Older alerts exist' only when the answer says more", async () => {
    const many = Array.from({ length: 101 }, (_, i) => alert(100 + i, { api_key_id: KEY_A1 }));
    await show(setup(ORG_A, accounts(many)).api);
    await section().findByText("Older alerts exist.");
    expect(await items()).toHaveLength(100);
    cleanup();
    await show(setup().api);
    await list();
    expect(section().queryByText("Older alerts exist.")).toBeNull();
  });
});

describe("who set a switch (§4.1)", () => {
  const status = (org: KillSwitchStatus["org"]): KillSwitchStatus => ({
    org,
    api_keys: [
      {
        api_key_id: KEY_A1,
        state: "on",
        since: "2026-12-01T09:40:00Z",
        set_by: "system",
        rule: "failure_burst",
      },
    ],
    global: { state: "off" },
  });
  it("says Levyrail by a rule, a person, an unknown value as sent, and nothing without set_by", async () => {
    const cases: [KillSwitchStatus["org"], string | null][] = [
      [
        { state: "on", since: "x", set_by: "system", rule: "spend_rate" },
        "Turned on by Levyrail, by the rule Spending fast (spend_rate), not by a person.",
      ],
      [{ state: "on", since: "x", set_by: "person" }, "Turned on by a person."],
      [{ state: "on", since: "x", set_by: "operator" }, "Set by: operator."],
      [{ state: "on", since: "x" }, null],
    ];
    for (const [org, text] of cases) {
      const { api } = setup(ORG_A, accounts(), () => ({
        getKillSwitch: () => Promise.resolve(status(org)),
      }));
      await show(api);
      const region = within(screen.getByRole("region", { name: "Kill switch" }));
      await region.findByTestId("org-switch");
      const all = screen.getByRole("region", { name: "Kill switch" }).textContent;
      if (text === null) expect(region.queryAllByText(/^(Turned on by|Set by)/)).toEqual([]);
      else expect(region.getByText(text)).toBeTruthy();
      expect(all).toContain(
        `Key ${KEY_A1}: switch on since 2026-12-01T09:40:00Z. Turned on by Levyrail, by the rule Many failures (failure_burst)`,
      );
      cleanup();
    }
  });
});

describe("late answers (§5.6)", () => {
  it("an older alert list or settings answer does not replace a newer one", async () => {
    const held = () => {
      const alerts: ((v: { data: AnomalyAlert[]; more: boolean }) => void)[] = [];
      const settings: ((v: AnomalySettings) => void)[] = [];
      const { api } = setup(ORG_A, accounts(), () => ({
        listAnomalyAlerts: () => new Promise((resolve) => alerts.push(resolve)),
        getAnomalySettings: () => new Promise((resolve) => settings.push(resolve)),
      }));
      return { api, alerts, settings };
    };
    const older = held();
    const newer = held();
    const { rerender } = render(<UsageAndSwitch api={older.api} alerts={older.api} />);
    rerender(<UsageAndSwitch api={newer.api} alerts={newer.api} />);
    const base = await setup().fake.getAnomalySettings();
    await act(async () => {
      newer.alerts[0]?.({ data: [BURST_A], more: false });
      newer.settings[0]?.({ ...base, spend_rate: { ...base.spend_rate, threshold: 77 } });
      await Promise.resolve();
    });
    await act(async () => {
      older.alerts[0]?.({ data: [SPEND_A, OVERAGE_A], more: true });
      older.settings[0]?.({ ...base, spend_rate: { ...base.spend_rate, threshold: 11 } });
      await Promise.resolve();
    });
    expect(await items()).toHaveLength(1);
    expect(section().queryByText("Older alerts exist.")).toBeNull();
    expect(section().getByTestId("stored-settings").textContent).toContain("threshold 77 %");
    expect(section().getByLabelText<HTMLInputElement>(SPEND).value).toBe("77");
  });
});

describe("settings (§5.7–5.9)", () => {
  it("shows the server's values with their source; overage has no stop control", async () => {
    await show(setup().api);
    const s = await settingsForm();
    expect(s.getByTestId("stored-settings").textContent).toContain(
      "Spending fast on, threshold 50 %, stop automatically off (default value)",
    );
    expect(s.getByLabelText<HTMLInputElement>(SPEND).value).toBe("50");
    expect(s.getByLabelText<HTMLInputElement>(BURST).value).toBe("5");
    expect(
      s.getByLabelText(/Spending fast: stop automatically/).closest("label")?.textContent,
    ).toMatch(/every\s+key/);
    expect(
      s.getByLabelText(/Many failures: stop automatically/).closest("label")?.textContent,
    ).toMatch(/one API key/);
    const overage = within(s.getByRole("group", { name: "An operation cost more than its hold" }));
    expect(overage.queryByLabelText(/stop automatically/)).toBeNull();
    expect(overage.getByText(/never stops anything/)).toBeTruthy();
    expect(saveButton().disabled).toBe(true);
    s.getByText(/Another person's save made at the same time can be replaced by yours/);
  });

  it("a settings read that failed shows an error, no values and no Save button", async () => {
    const { api } = setup(ORG_A, accounts(), () => ({
      getAnomalySettings: () => Promise.reject(new TypeError("down")),
    }));
    await show(api);
    await section().findByText(/Could not read the settings/);
    expect(section().queryByRole("button", { name: SAVE })).toBeNull();
    expect(section().queryByTestId("stored-settings")).toBeNull();
    expect(section().queryByLabelText(SPEND)).toBeNull();
  });

  it.each([
    ["", SPEND],
    ["0", SPEND],
    ["05", SPEND],
    ["+5", SPEND],
    ["-1", SPEND],
    ["5.0", SPEND],
    ["1.5", SPEND],
    ["1e2", SPEND],
    [" 5", SPEND],
    ["5 ", SPEND],
    ["１", SPEND],
    ["101", SPEND],
    ["1001", BURST],
    ["0", BURST],
  ])("refuses the threshold %j with a reason and Save disabled", async (text, label) => {
    await show(setup().api);
    await settingsForm();
    type(label, text);
    expect(saveButton().disabled).toBe(true);
    expect(section().getByText(/^Write a whole (percentage|number) from 1 to/)).toBeTruthy();
  });

  it.each([
    [SPEND, "1", 1],
    [SPEND, "100", 100],
    [BURST, "1000", 1000],
  ])(
    "accepts %s = %s and sends the whole object with a JSON integer",
    async (label, text, value) => {
      const { api, sent } = setup();
      await show(api);
      await settingsForm();
      type(label, text);
      expect(saveButton().disabled).toBe(false);
      fireEvent.click(saveButton());
      await section().findByText(/^Settings saved/);
      expect(sent).toHaveLength(1);
      const body = sent[0];
      const threshold =
        label === SPEND ? body?.spend_rate.threshold : body?.failure_burst.threshold;
      expect(threshold).toBe(value);
      expect(Number.isInteger(threshold)).toBe(true);
      expect(body).toEqual({
        spend_rate: {
          enabled: true,
          threshold: label === SPEND ? value : 50,
          auto_switch: "off",
        },
        failure_burst: {
          enabled: true,
          threshold: label === BURST ? value : 5,
          auto_switch: "on",
        },
        overage: { enabled: true },
      });
      expect(section().getByTestId("stored-settings").textContent).toContain(
        "set by your workspace",
      );
    },
  );

  it("keeps Save disabled until a value differs from the stored one", async () => {
    await show(setup().api);
    await settingsForm();
    type(SPEND, "51");
    expect(saveButton().disabled).toBe(false);
    type(SPEND, "50");
    expect(saveButton().disabled).toBe(true);
  });

  it.each([
    [
      new ApiProblem({ status: 400, code: "validation_failed" }),
      "Settings not changed (validation_failed).",
    ],
    [
      new ApiProblem({ status: 403, code: "wrong_principal_kind" }),
      "Settings not changed (wrong_principal_kind).",
    ],
    [
      new ApiProblem({ status: 403, code: "forbidden_scope" }),
      "Settings not changed (forbidden_scope).",
    ],
    [new ApiProblem({ status: 403, code: "csrf_failed" }), "Settings not changed (csrf_failed)."],
    // The API's time budget also answers 503 service_unavailable while the save may still commit
    // (apps/api/src/app.ts), so this code cannot say "not changed" (hard rule 5).
    [new ApiProblem({ status: 503, code: "service_unavailable" }), "No clear answer arrived"],
    [new RequestTimeout("slow"), "No clear answer arrived"],
    [new ApiProblem({ status: 500, code: "internal" }), "No clear answer arrived"],
    [new ApiProblem({ status: 503, code: "unknown" }), "No clear answer arrived"],
  ])(
    "after %s it says the right outcome, keeps the form and reads the settings again",
    async (err, text) => {
      let reads = 0;
      const { api, switchCalls } = setup(ORG_A, accounts(), (a) => ({
        setAnomalySettings: () => Promise.reject(err),
        getAnomalySettings: () => {
          reads += 1;
          return a.getAnomalySettings();
        },
      }));
      await show(api);
      await settingsForm();
      type(BURST, "7");
      fireEvent.click(saveButton());
      const shown = await section().findByText((t) => t.startsWith(text));
      expect(shown.textContent).not.toMatch(
        text.startsWith("No clear") ? /not changed/ : /may or may not/,
      );
      expect(reads).toBe(2);
      expect(section().getByLabelText<HTMLInputElement>(BURST).value).toBe("7");
      expect(section().getByTestId("stored-settings").textContent).toContain("threshold 5,");
      expect(switchCalls).toEqual([]);
    },
  );
});

describe("settings, after the review of 12fb65b0", () => {
  it("toggles go into the whole object and enable Save", async () => {
    const { api, sent } = setup();
    await show(api);
    await settingsForm();
    fireEvent.click(section().getByLabelText("Spending fast: on"));
    fireEvent.click(section().getByLabelText(/Spending fast: stop automatically/));
    fireEvent.click(section().getByLabelText(/Many failures: stop automatically/));
    fireEvent.click(section().getByLabelText("Many failures: on"));
    fireEvent.click(section().getByLabelText("Cost above its hold: on"));
    expect(saveButton().disabled).toBe(false);
    fireEvent.click(saveButton());
    await section().findByText(/^Settings saved/);
    expect(sent).toEqual([
      {
        spend_rate: { enabled: false, threshold: 50, auto_switch: "on" },
        failure_burst: { enabled: false, threshold: 5, auto_switch: "off" },
        overage: { enabled: false },
      },
    ]);
  });

  it("a save the server applied but whose answer was lost shows the stored values after the re-read", async () => {
    const { api } = setup(ORG_A, accounts(), (a) => ({
      setAnomalySettings: async (body) => {
        await a.setAnomalySettings(body);
        throw new RequestTimeout("lost");
      },
    }));
    await show(api);
    await settingsForm();
    type(BURST, "7");
    fireEvent.click(saveButton());
    await section().findByText(/^No clear answer arrived/);
    expect(section().getByTestId("stored-settings").textContent).toContain("threshold 7,");
    expect(section().getByLabelText<HTMLInputElement>(BURST).value).toBe("7");
    expect(saveButton().disabled).toBe(true);
  });

  it("the form and the typed value stay on screen while the settings are read again", async () => {
    let hold: ((v: AnomalySettings) => void) | null = null;
    let reads = 0;
    const { api } = setup(ORG_A, accounts(), (a) => ({
      getAnomalySettings: () => {
        reads += 1;
        return reads === 1
          ? a.getAnomalySettings()
          : new Promise<AnomalySettings>((resolve) => {
              hold = resolve;
            });
      },
    }));
    await show(api);
    await settingsForm();
    type(BURST, "7");
    fireEvent.click(saveButton());
    await waitFor(() => {
      expect(hold).not.toBeNull();
    });
    expect(section().getByLabelText<HTMLInputElement>(BURST).value).toBe("7");
    expect(section().getByTestId("stored-settings")).toBeTruthy();
    expect(section().queryByText(/^Settings saved/)).toBeNull();
    await act(async () => {
      hold?.(await setup().fake.getAnomalySettings());
    });
    await section().findByText(/^Settings saved/);
  });

  it("a re-read that fails after a save does not claim values are shown", async () => {
    let reads = 0;
    const { api } = setup(ORG_A, accounts(), (a) => ({
      setAnomalySettings: () => Promise.reject(new RequestTimeout("lost")),
      getAnomalySettings: () => {
        reads += 1;
        return reads === 1 ? a.getAnomalySettings() : Promise.reject(new TypeError("down"));
      },
    }));
    await show(api);
    await settingsForm();
    type(BURST, "7");
    fireEvent.click(saveButton());
    await section().findByText(/Could not read the settings/);
    const text = screen.getByRole("region", { name: "Alerts" }).textContent;
    expect(text).toContain("No clear answer arrived");
    expect(text).not.toContain("The values shown are what the server has now");
    expect(section().queryByRole("button", { name: SAVE })).toBeNull();
  });

  it("a double click on Save sends one request", async () => {
    const { api, sent } = setup();
    await show(api);
    await settingsForm();
    type(BURST, "8");
    const form = saveButton().closest("form");
    if (form === null) throw new Error("no form");
    fireEvent.submit(form);
    fireEvent.submit(form);
    await section().findByText(/^Settings saved/);
    expect(sent).toHaveLength(1);
  });

  it("Try again reads the settings after a failed first read", async () => {
    let reads = 0;
    const { api } = setup(ORG_A, accounts(), (a) => ({
      getAnomalySettings: () => {
        reads += 1;
        return reads === 1 ? Promise.reject(new TypeError("down")) : a.getAnomalySettings();
      },
    }));
    await show(api);
    const retry = await section().findByRole("button", { name: "Try again" });
    fireEvent.click(retry);
    expect((await section().findByLabelText<HTMLInputElement>(BURST)).value).toBe("5");
  });

  it("a refused threshold is tied to its input", async () => {
    await show(setup().api);
    await settingsForm();
    type(SPEND, "101");
    const input = section().getByLabelText(SPEND);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const note = document.getElementById(input.getAttribute("aria-describedby") ?? "");
    expect(note?.textContent).toMatch(/^Write a whole percentage/);
  });

  it("micros sent as a number are printed as sent; an unknown rule without a budget guesses none", async () => {
    const odd = {
      ...alert(1, { rule: "spend_rate", budget: { budget_id: id(0xbd), currency: "EUR" } }),
      spend: { observed_micros: 12, limit_micros: "" },
    } as unknown as AnomalyAlert;
    await show(setup(ORG_A, accounts([odd, alert(2, { rule: "slow_drift" })])).api);
    const [first, second] = await items();
    expect(first).toContain("Observed 12 (sent as a number) EUR");
    expect(first).toContain("limit not reported EUR");
    expect(second).toContain("slow_drift: Subject not reported.");
  });
});

describe("an api change during a save", () => {
  it("the previous api's save does not replace the new api's settings", async () => {
    let release: (() => void) | null = null;
    const older = setup(ORG_A, accounts(), (a) => ({
      setAnomalySettings: (body) =>
        new Promise((resolve) => {
          release = () => {
            resolve(a.setAnomalySettings(body));
          };
        }),
    }));
    const newer = setup(ORG_B);
    const { rerender } = render(<UsageAndSwitch api={older.api} alerts={older.api} />);
    await screen.findByRole("region", { name: "Alerts" }); // shown after the first reads
    await settingsForm();
    type(BURST, "9");
    fireEvent.click(saveButton());
    rerender(<UsageAndSwitch api={newer.api} alerts={newer.api} />);
    await settingsForm();
    await act(async () => {
      release?.();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(section().getByTestId("stored-settings").textContent).toContain("threshold 5,");
    expect(section().getByLabelText<HTMLInputElement>(BURST).value).toBe("5");
    expect(section().queryByText(/^Settings saved/)).toBeNull();
  });
});

describe("helpers", () => {
  it("parseThreshold builds the integer from digits and checks the range", () => {
    expect(parseThreshold("100", "percent")).toEqual({ whole: 100 });
    expect(parseThreshold("1000", "count")).toEqual({ whole: 1000 });
    expect("reason" in parseThreshold("1000", "percent")).toBe(true);
    expect("reason" in parseThreshold("٣", "count")).toBe(true);
  });

  it("an AnomalyApi with no alerts section is not rendered", async () => {
    const { api } = setup();
    render(<UsageAndSwitch api={api} />);
    await screen.findByTestId("org-switch");
    expect(screen.queryByRole("region", { name: "Alerts" })).toBeNull();
  });
});
