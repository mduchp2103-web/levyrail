// LEV-014: public schemas of the policy document and the kill switch (docs/api-spec-v1.md §4.5, §4.6). Every negative case changes one
// field of a valid example, so it can only fail for the reason its name gives.
import {
  KillSwitchStatus,
  PolicyDocument,
  PolicyVersion,
  PublishPolicyRequest,
  PublishPolicyResponse,
  SetKillSwitchRequest,
} from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";

const ID = "01900000-0000-7000-8000-000000000000";
const T = "2026-12-10T10:00:00Z";
const HASH = "a".repeat(64);

interface Parser {
  safeParse(value: unknown): { success: boolean };
}
const ok = (schema: Parser, value: unknown) => schema.safeParse(value).success;

// The example of ADR-008 §2.3.
const policy = {
  schema: "levyrail.policy.v1",
  default: "REQUIRE_APPROVAL",
  rules: [
    {
      id: "small-http",
      effect: "ALLOW",
      when: {
        action_type: ["http.request", "cms.*"],
        estimated_cost: { currency: "USD", lte_micros: "500000" },
        target: { hosts: ["api.example.com", "*.example.org"] },
        time_utc: { days: ["mon", "tue", "wed", "thu", "fri"], from: "08:00", to: "18:00" },
      },
    },
  ],
};
const killSwitch = { scope: "api_key", api_key_id: ID, state: "on", reason: "leaked key" };
describe("request schemas", () => {
  const requests: [string, Parser, object][] = [
    ["PublishPolicyRequest", PublishPolicyRequest, { document: policy }],
    ["SetKillSwitchRequest", SetKillSwitchRequest, killSwitch],
  ];
  it.each(requests)("%s accepts its documented example", (_name, schema, example) => {
    expect(ok(schema, example)).toBe(true);
  });
  it.each(requests)("%s refuses a principal or any unknown field", (_name, schema, example) => {
    for (const field of ["org_id", "client_id", "agent_id", "user_id", "extra"])
      expect(ok(schema, { ...example, [field]: ID }), field).toBe(false);
  });
});

describe("policy document", () => {
  const parse = (over: object) => ok(PolicyDocument, { ...policy, ...over });
  const rule = policy.rules[0] as (typeof policy.rules)[number];
  const withWhen = (when: object) => parse({ rules: [{ ...rule, when }] });
  const cond = (over: object) => withWhen({ ...rule.when, ...over });

  it("accepts the ADR-008 example, a rule without `when`, and an empty rule list", () => {
    expect(parse({})).toBe(true);
    expect(parse({ rules: [{ id: "deny-all", effect: "DENY" }] })).toBe(true);
    expect(parse({ rules: [] })).toBe(true);
    expect(parse({ default: "DENY" })).toBe(true);
  });

  it("refuses a default of ALLOW, another schema, an unknown key, and over 100 rules", () => {
    expect(parse({ default: "ALLOW" })).toBe(false);
    expect(parse({ schema: "levyrail.policy.v2" })).toBe(false);
    expect(parse({ priority: 1 })).toBe(false);
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ ...rule, id: `r${String(i)}` }));
    expect(parse({ rules: many(100) })).toBe(true);
    expect(parse({ rules: many(101) })).toBe(false);
  });

  it("is strict inside a rule and inside every condition", () => {
    expect(parse({ rules: [{ ...rule, priority: 1 }] })).toBe(false);
    expect(cond({ geo: "EU" })).toBe(false);
    expect(cond({ estimated_cost: { currency: "USD", lte_micros: "1", note: "x" } })).toBe(false);
    expect(cond({ target: { hosts: ["a.example.com"], port: 443 } })).toBe(false);
    expect(cond({ time_utc: { days: ["mon"], from: "08:00", to: "18:00", tz: "UTC" } })).toBe(
      false,
    );
  });

  it("holds cost thresholds as canonical strings with a currency", () => {
    const cost = (over: object) => cond({ estimated_cost: { currency: "USD", ...over } });
    expect(cost({ lte_micros: "500000", gte_micros: "0" })).toBe(true);
    for (const bad of [500000, "-1", "05", "1e3", "9".repeat(31)])
      expect(cost({ lte_micros: bad }), String(bad)).toBe(false);
    expect(cond({ estimated_cost: { lte_micros: "1" } })).toBe(false);
    expect(cost({ currency: "usd", lte_micros: "1" })).toBe(false);
  });

  it("takes action types, hosts and URL prefixes only in their documented forms", () => {
    const types = (action_type: unknown) => cond({ action_type });
    for (const good of [["http.request"], ["cms.*"], ["custom.send_invoice_email", "social.*"]])
      expect(types(good), JSON.stringify(good)).toBe(true);
    for (const bad of [["*"], ["cms.*.x"], ["CMS.post"], ["cms."], [], "http.request"])
      expect(types(bad), JSON.stringify(bad)).toBe(false);

    const hosts = (h: unknown) => cond({ target: { hosts: h } });
    for (const good of [["api.example.com"], ["*.example.org"], ["localhost"]])
      expect(hosts(good), JSON.stringify(good)).toBe(true);
    for (const bad of [["*."], ["*example.org"], ["API.example.com"], ["a b"], ["a..b"], [""], []])
      expect(hosts(bad), JSON.stringify(bad)).toBe(false);

    const prefixes = (u: unknown) => cond({ target: { url_prefixes: u } });
    expect(prefixes(["https://api.example.com/v1/"])).toBe(true);
    for (const bad of [["ftp://x.example.com"], ["api.example.com/v1"], [""], []])
      expect(prefixes(bad), JSON.stringify(bad)).toBe(false);
  });

  it("takes a UTC window with whole-minute clock times and at least one day", () => {
    const win = (over: object) =>
      cond({ time_utc: { days: ["sat"], from: "22:00", to: "06:00", ...over } });
    expect(win({})).toBe(true); // a window may wrap midnight
    for (const bad of ["24:00", "8:00", "08:60", "08:00:00", ""])
      expect(win({ from: bad }), bad).toBe(false);
    expect(win({ days: [] })).toBe(false);
    expect(win({ days: ["monday"] })).toBe(false);
  });

  it("bounds a window to seven days, a host to 253 characters and a URL prefix to 2048", () => {
    const days = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
    const win = (d: string[]) => cond({ time_utc: { days: d, from: "08:00", to: "18:00" } });
    expect(win(days)).toBe(true);
    expect(win([...days, "mon"])).toBe(false);
    const host = [63, 63, 63, 61].map((n) => "a".repeat(n)).join("."); // 253 characters
    expect(host).toHaveLength(253);
    expect(cond({ target: { hosts: [host] } })).toBe(true);
    expect(cond({ target: { hosts: [`${host}a`] } })).toBe(false);
    const prefix = `https://${"a".repeat(2040)}`;
    expect(cond({ target: { url_prefixes: [prefix] } })).toBe(true);
    expect(cond({ target: { url_prefixes: [`${prefix}a`] } })).toBe(false);
  });

  it("takes only a capital-free action type, and an effect from the three decisions", () => {
    for (const bad of ["Cms.post", "cms.Post", "1cms.post"])
      expect(cond({ action_type: [bad] }), bad).toBe(false);
    for (const effect of ["ALLOW", "DENY", "REQUIRE_APPROVAL"])
      expect(parse({ rules: [{ ...rule, effect }] }), effect).toBe(true);
    for (const bad of ["MAYBE", "allow", "", "REQUIRE"])
      expect(parse({ rules: [{ ...rule, effect: bad }] }), bad).toBe(false);
  });

  it("answers a publish with the version, the hash and the time", () => {
    const answer = { version: 4, document_hash: HASH, created_at: T };
    expect(ok(PublishPolicyResponse, answer)).toBe(true);
    for (const bad of [0, -1, 1.5, "4", null]) {
      expect(ok(PublishPolicyResponse, { ...answer, version: bad }), String(bad)).toBe(false);
    }
    expect(ok(PublishPolicyResponse, { ...answer, document_hash: "abc" })).toBe(false);
    expect(ok(PublishPolicyResponse, { ...answer, created_at: "yesterday" })).toBe(false);
    expect(ok(PublishPolicyResponse, { ...answer, extra: 1 })).toBe(false);
  });

  it("takes a rule id in a fixed form", () => {
    for (const id of ["small-http", "r1", "a_b-c"])
      expect(parse({ rules: [{ ...rule, id }] }), id).toBe(true);
    for (const id of ["", "Small", "-x", "a b", "x".repeat(65)])
      expect(parse({ rules: [{ ...rule, id }] }), id).toBe(false);
  });

  it("answers GET /v1/policy with a null version when the org has none", () => {
    const active = { version: 3, document_hash: HASH, created_at: T, document: policy };
    expect(ok(PolicyVersion, { version: null })).toBe(true);
    expect(ok(PolicyVersion, active)).toBe(true);
    expect(ok(PolicyVersion, { ...active, version: 0 })).toBe(false);
    expect(ok(PolicyVersion, { version: null, document: policy })).toBe(false);
    expect(ok(PolicyVersion, { ...active, document: { ...policy, default: "ALLOW" } })).toBe(false);
  });
});

describe("kill switch", () => {
  const set = (over: object) =>
    ok(SetKillSwitchRequest, { scope: "org", state: "on", reason: "stop", ...over });

  it("ties api_key_id to the api_key scope", () => {
    expect(set({})).toBe(true);
    expect(set({ api_key_id: ID })).toBe(false);
    expect(set({ scope: "api_key" })).toBe(false);
    expect(set({ scope: "api_key", api_key_id: ID })).toBe(true);
    expect(set({ scope: "global" })).toBe(false); // the global switch has no public route
    expect(set({ state: "toggle" })).toBe(false);
  });

  it("needs a reason a person can read: at most 500 characters after NFC", () => {
    const cp = (n: number) => String.fromCodePoint(n);
    expect(set({ reason: "x".repeat(500) })).toBe(true);
    expect(set({ reason: "x".repeat(501) })).toBe(false);
    expect(set({ reason: `e${cp(0x301)}`.repeat(400) })).toBe(true); // 400 characters after NFC
    expect(set({ reason: cp(0x1f600).repeat(500) })).toBe(true); // one character each
    expect(set({ reason: cp(0x1f600).repeat(501) })).toBe(false);
  });

  it("refuses a reason that is blank, unreadable or shows another text", () => {
    const cp = (n: number) => String.fromCodePoint(n);
    const bad = ["", "   ", cp(0x200b), cp(0x3164), cp(0x301), `a${cp(0)}b`, `a${cp(0x85)}b`];
    bad.push(`ok${cp(0xd800)}`, `ok${cp(0x202e)}not`, `ok${cp(0xe0041)}`);
    for (const reason of bad) expect(set({ reason }), JSON.stringify(reason)).toBe(false);
    expect(set({ reason: `leaked key ${cp(0x1f511)}` })).toBe(true);
  });

  it("shows a tenant only whether the global switch is on", () => {
    const status = { org: { state: "off", since: null }, api_keys: [], global: { state: "on" } };
    expect(ok(KillSwitchStatus, status)).toBe(true);
    expect(ok(KillSwitchStatus, { ...status, global: { state: "on", reason: "ops" } })).toBe(false);
    expect(
      ok(KillSwitchStatus, { ...status, api_keys: [{ api_key_id: ID, state: "on", since: T }] }),
    ).toBe(true);
    expect(
      ok(KillSwitchStatus, {
        ...status,
        api_keys: [{ api_key_id: ID, state: "on", since: T, reason: "x" }],
      }),
    ).toBe(false);
  });
});
