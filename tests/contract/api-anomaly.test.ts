// LEV-019 (debut feature 4): the public schemas of the anomaly alerts and their settings
// (docs/api-spec-v1.md §4.6a; docs/debut/f4-anomaly-kill-switch-spec.md) and the two fields the kill
// switch status gains (`set_by`, `rule`). Every negative case changes one part of a valid example.
import { describe, expect, it } from "vitest";
import {
  AnomalyAlertList,
  AnomalySettings,
  KillSwitchStatus,
  SetAnomalySettingsRequest,
} from "../../packages/contracts/src/api/index.js";

const ID = "01900000-0000-7000-8000-000000000000";
const ID2 = "01900000-0000-7000-8000-000000000001";
const T = "2026-12-10T10:00:00Z";

interface Parser {
  safeParse(value: unknown): { success: boolean };
}
const ok = (schema: Parser, value: unknown) => schema.safeParse(value).success;
const without = (o: object, field: string) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k !== field));

const burst = {
  id: ID,
  rule: "failure_burst",
  recorded_at: T,
  window_start: "2026-12-10T09:45:00Z",
  window_end: T,
  observed: 5,
  threshold: 5,
  api_key_id: ID2,
  budget: null,
  spend: null,
  kill_switch: { scope: "api_key", api_key_id: ID2 },
};
const spend = {
  ...burst,
  id: ID2,
  rule: "spend_rate",
  observed: 60,
  threshold: 50,
  api_key_id: null,
  budget: { budget_id: ID, currency: "USD" },
  spend: { observed_micros: "600000000", limit_micros: "1000000000" },
  kill_switch: null,
};
const overage = { ...spend, rule: "overage", observed: 1, threshold: 1, spend: null };

describe("AnomalyAlertList (GET /v1/anomaly/alerts)", () => {
  const list = (over: object) =>
    ok(AnomalyAlertList, { data: [burst, spend, overage], more: false, ...over });

  it("accepts the three rules and an empty page", () => {
    expect(list({})).toBe(true);
    expect(list({ data: [], more: true })).toBe(true);
    expect(ok(AnomalyAlertList, without({ data: [], more: false }, "more"))).toBe(false);
  });

  it("is a page of at most 100 with no cursor", () => {
    expect(list({ data: Array.from({ length: 100 }, () => burst) })).toBe(true);
    expect(list({ data: Array.from({ length: 101 }, () => burst) })).toBe(false);
    expect(list({ next_cursor: null })).toBe(false);
  });

  it("money is an integer string, never a number; counts are integers", () => {
    const one = (over: object) => list({ data: [{ ...spend, ...over }] });
    expect(one({ spend: { observed_micros: 600000000, limit_micros: "1" } })).toBe(false);
    expect(one({ spend: { observed_micros: "1", limit_micros: "1.5" } })).toBe(false);
    expect(one({ spend: { observed_micros: "1", limit_micros: "01" } })).toBe(false);
    expect(one({ spend: { observed_micros: "1" } })).toBe(false);
    expect(one({ observed: 1.5 })).toBe(false);
    expect(one({ observed: -1 })).toBe(false);
    expect(one({ threshold: 0 })).toBe(false);
    expect(one({ budget: { budget_id: ID, currency: "usd" } })).toBe(false);
  });

  it("a rule carries what it counted: a burst a key, a spend or overage a budget", () => {
    const one = (a: object) => list({ data: [a] });
    expect(one({ ...burst, api_key_id: null })).toBe(false);
    expect(one({ ...burst, budget: spend.budget })).toBe(false);
    expect(one({ ...spend, budget: null })).toBe(false);
    expect(one({ ...spend, spend: null })).toBe(false);
    expect(one({ ...burst, spend: spend.spend })).toBe(false);
    expect(one({ ...overage, spend: spend.spend })).toBe(false);
    expect(one({ ...spend, api_key_id: ID2 })).toBe(false);
    expect(one({ ...overage, budget: null })).toBe(false);
  });

  it("the switch an alert turned on is an org or api_key one, never global", () => {
    const one = (kill_switch: unknown) => list({ data: [{ ...burst, kill_switch }] });
    expect(one({ scope: "org", api_key_id: null })).toBe(true);
    expect(one({ scope: "api_key", api_key_id: null })).toBe(false);
    expect(one({ scope: "org", api_key_id: ID2 })).toBe(false);
    expect(one({ scope: "global", api_key_id: null })).toBe(false);
    expect(one({ scope: "org", api_key_id: null, reason: "anomaly:spend_rate" })).toBe(false);
  });

  it("rule is an open set: a rule this contract does not know yet is still readable", () => {
    expect(
      list({ data: [{ ...burst, rule: "unusual_hour", api_key_id: null, budget: null }] }),
    ).toBe(true);
  });

  it("holds counts and ids only: no payload, reason, org or user, at every level", () => {
    for (const field of ["org_id", "payload", "reason", "user_id", "kill_switch_id", "extra"])
      expect(list({ data: [{ ...burst, [field]: "x" }] }), field).toBe(false);
    expect(list({ data: [{ ...spend, budget: { ...spend.budget, limit: "1" } }] })).toBe(false);
    expect(list({ org_id: ID })).toBe(false);
    expect(list({ data: [{ ...burst, recorded_at: "2026-12-10T17:00:00+07:00" }] })).toBe(false);
  });
});

const settings = {
  spend_rate: { enabled: true, threshold: 50, auto_switch: "off", source: "default" },
  failure_burst: { enabled: true, threshold: 5, auto_switch: "on", source: "default" },
  overage: { enabled: true, source: "default" },
  updated_at: null,
};
const request = {
  spend_rate: { enabled: true, threshold: 40, auto_switch: "on" },
  failure_burst: { enabled: true, threshold: 10, auto_switch: "on" },
  overage: { enabled: false },
};

describe("AnomalySettings (GET and PUT /v1/anomaly/settings answer)", () => {
  it("shows the effective values with defaults applied and where each came from", () => {
    expect(ok(AnomalySettings, settings)).toBe(true);
    expect(ok(AnomalySettings, { ...settings, updated_at: T })).toBe(true);
    expect(
      ok(AnomalySettings, { ...settings, spend_rate: { ...settings.spend_rate, source: "set" } }),
    ).toBe(true);
    expect(
      ok(AnomalySettings, { ...settings, spend_rate: { ...settings.spend_rate, source: "guess" } }),
    ).toBe(false);
    for (const rule of ["spend_rate", "failure_burst", "overage", "updated_at"])
      expect(ok(AnomalySettings, without(settings, rule)), `without ${rule}`).toBe(false);
  });

  it("overage only alerts: it has no threshold and no switch", () => {
    for (const field of ["threshold", "auto_switch"])
      expect(
        ok(AnomalySettings, { ...settings, overage: { ...settings.overage, [field]: 1 } }),
        field,
      ).toBe(false);
  });

  it("is strict and names no tenant", () => {
    expect(ok(AnomalySettings, { ...settings, org_id: ID })).toBe(false);
    expect(
      ok(AnomalySettings, { ...settings, failure_burst: { ...settings.failure_burst, x: 1 } }),
    ).toBe(false);
  });
});

describe("SetAnomalySettingsRequest (PUT /v1/anomaly/settings body)", () => {
  const put = (over: object) => ok(SetAnomalySettingsRequest, { ...request, ...over });

  it("takes the whole object: every rule, no `source`, no `updated_at`", () => {
    expect(ok(SetAnomalySettingsRequest, request)).toBe(true);
    for (const rule of ["spend_rate", "failure_burst", "overage"])
      expect(ok(SetAnomalySettingsRequest, without(request, rule)), `without ${rule}`).toBe(false);
    expect(put({ updated_at: T })).toBe(false);
    expect(put({ spend_rate: { ...request.spend_rate, source: "set" } })).toBe(false);
  });

  it("thresholds are integers: a percentage 1–100, a count 1–1000; nothing else", () => {
    const sr = (threshold: unknown) => put({ spend_rate: { ...request.spend_rate, threshold } });
    const fb = (threshold: unknown) =>
      put({ failure_burst: { ...request.failure_burst, threshold } });
    expect(sr(1) && sr(100) && fb(1) && fb(1000)).toBe(true);
    for (const bad of [0, 101, -1, 50.5, "50", null, 1e3])
      expect(sr(bad), `spend ${String(bad)}`).toBe(false);
    for (const bad of [0, 1001, -1, 5.5, "5", null])
      expect(fb(bad), `burst ${String(bad)}`).toBe(false);
  });

  it("auto_switch is on or off; overage cannot switch", () => {
    expect(put({ spend_rate: { ...request.spend_rate, auto_switch: "maybe" } })).toBe(false);
    expect(put({ spend_rate: { ...request.spend_rate, enabled: "yes" } })).toBe(false);
    expect(put({ overage: { enabled: true, auto_switch: "on" } })).toBe(false);
    expect(put({ overage: { enabled: true, threshold: 1 } })).toBe(false);
  });

  it("never carries a principal: tenant and caller come from the credential (hard rule 2)", () => {
    for (const field of ["org_id", "client_id", "agent_id", "user_id", "actor_label", "extra"])
      expect(put({ [field]: ID }), field).toBe(false);
  });
});

describe("KillSwitchStatus says who set a switch", () => {
  const status = {
    org: { state: "on", since: T, set_by: "system", rule: "spend_rate" },
    api_keys: [{ api_key_id: ID, state: "on", since: T, set_by: "person", rule: null }],
    global: { state: "off" },
  };
  it("set_by and rule are optional (older rows have neither) and strict", () => {
    expect(ok(KillSwitchStatus, status)).toBe(true);
    expect(
      ok(KillSwitchStatus, {
        org: { state: "off", since: null },
        api_keys: [{ api_key_id: ID, state: "on", since: T }],
        global: { state: "off" },
      }),
    ).toBe(true);
    expect(
      ok(KillSwitchStatus, {
        ...status,
        org: { ...status.org, set_by: null, rule: null, since: T },
      }),
    ).toBe(true);
    expect(
      ok(KillSwitchStatus, { ...status, org: { ...status.org, reason: "anomaly:spend_rate" } }),
    ).toBe(false);
  });
  it("a rule is named only for a switch the system set", () => {
    expect(ok(KillSwitchStatus, { ...status, org: { ...status.org, set_by: "person" } })).toBe(
      false,
    );
    expect(
      ok(KillSwitchStatus, { ...status, org: { state: "on", since: T, rule: "spend_rate" } }),
    ).toBe(false);
  });
});
