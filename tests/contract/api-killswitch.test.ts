// LEV-014: the public schemas of the org and api-key kill switch (docs/api-spec-v1.md §4.6).
// Every negative case changes one part of a valid example, so it can only fail for the reason its
// name gives. Invisible and unusual characters are built with String.fromCodePoint, never typed.
import {
  KillSwitchRecord,
  KillSwitchStatus,
  SetKillSwitchRequest,
} from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";

const ID = "01900000-0000-7000-8000-000000000000";
const ID2 = "01900000-0000-7000-8000-000000000001";
const T = "2026-12-10T10:00:00Z";
const cp = (n: number) => String.fromCodePoint(n);

interface Parser {
  safeParse(value: unknown): { success: boolean };
}
const ok = (schema: Parser, value: unknown) => schema.safeParse(value).success;
const without = (o: object, field: string) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k !== field));

const request = { scope: "api_key", api_key_id: ID, state: "on", reason: "leaked key" };
const record = {
  scope: "api_key",
  api_key_id: ID,
  state: "on",
  reason: "leaked key",
  occurred_at: T,
};
const status = {
  org: { state: "off", since: null },
  api_keys: [{ api_key_id: ID, state: "on", since: T }],
  global: { state: "off" },
};

describe("SetKillSwitchRequest", () => {
  const set = (over: object) =>
    ok(SetKillSwitchRequest, { scope: "org", state: "on", reason: "stop", ...over });

  it("accepts its examples and refuses a principal or any unknown field", () => {
    expect(ok(SetKillSwitchRequest, request)).toBe(true);
    expect(set({})).toBe(true);
    for (const field of ["org_id", "client_id", "agent_id", "user_id", "actor_label", "extra"])
      expect(ok(SetKillSwitchRequest, { ...request, [field]: ID }), field).toBe(false);
    for (const field of ["scope", "state", "reason"])
      expect(ok(SetKillSwitchRequest, without(request, field)), `without ${field}`).toBe(false);
  });

  it("ties api_key_id to the api_key scope, and lets a client send back what it read", () => {
    expect(set({ scope: "api_key", api_key_id: ID })).toBe(true);
    expect(set({ scope: "api_key" })).toBe(false);
    expect(set({ scope: "api_key", api_key_id: null })).toBe(false);
    expect(set({ scope: "api_key", api_key_id: "not-a-uuid" })).toBe(false);
    expect(set({ api_key_id: ID })).toBe(false); // org with a key
    expect(set({ api_key_id: null })).toBe(true); // org, as an answer shows it
  });

  it("has no global scope, and fixed spellings of scope and state", () => {
    for (const bad of ["global", "GLOBAL", "org ", "ORG", ""])
      expect(set({ scope: bad }), bad).toBe(false);
    for (const bad of ["toggle", "ON", true, 1, ""])
      expect(set({ state: bad }), String(bad)).toBe(false);
    expect(set({ state: "off" })).toBe(true);
  });

  it("needs a reason of at most 500 characters counted after NFC", () => {
    expect(set({ reason: "x".repeat(500) })).toBe(true);
    expect(set({ reason: "x".repeat(501) })).toBe(false);
    expect(set({ reason: `e${cp(0x301)}`.repeat(400) })).toBe(true); // 400 characters after NFC
    expect(set({ reason: cp(0x1f600).repeat(500) })).toBe(true); // one character each
    expect(set({ reason: cp(0x1f600).repeat(501) })).toBe(false);
  });

  it("refuses a reason that is blank, unreadable or shows another text", () => {
    const blank = ["", "   ", "\n\t", cp(0x200b), cp(0x3164), cp(0x2800), cp(0x301), cp(0xfe0f)];
    const unreadable = [
      `a${cp(0)}b`,
      `a${cp(7)}b`,
      `a${cp(0x85)}b`,
      `ok${cp(0xd800)}`,
      `${cp(0xdc00)}a`,
    ];
    const hiding = [`ok${cp(0x202e)}not`, `a${cp(0x2066)}b${cp(0x2069)}`, `ok${cp(0xe0041)}`];
    for (const reason of [...blank, ...unreadable, ...hiding])
      expect(set({ reason }), JSON.stringify(reason)).toBe(false);
    expect(set({ reason: `leaked key ${cp(0x1f511)}` })).toBe(true);
    expect(set({ reason: "line one\nline two\tend" })).toBe(true);
  });
});

describe("KillSwitchRecord", () => {
  const rec = (over: object) => ok(KillSwitchRecord, { ...record, ...over });

  it("accepts the example and an org row whose key is null", () => {
    expect(rec({})).toBe(true);
    expect(rec({ scope: "org", api_key_id: null })).toBe(true);
    expect(rec({ state: "off" })).toBe(true);
  });

  it("ties api_key_id to the api_key scope, as the request does", () => {
    expect(rec({ scope: "org" })).toBe(false); // org with a key
    expect(rec({ api_key_id: null })).toBe(false); // api_key without one
    expect(rec({ scope: "global", api_key_id: null })).toBe(false);
  });

  it("is strict, complete and UTC", () => {
    for (const field of Object.keys(record))
      expect(ok(KillSwitchRecord, without(record, field)), `without ${field}`).toBe(false);
    expect(rec({ org_id: ID })).toBe(false);
    expect(rec({ actor_label: "ops" })).toBe(false);
    expect(rec({ occurred_at: "2026-12-10T17:00:00+07:00" })).toBe(false);
    expect(rec({ occurred_at: "2026-12-10T10:00:00" })).toBe(false);
    expect(rec({ state: "toggle" })).toBe(false);
  });
});

describe("KillSwitchStatus", () => {
  const st = (over: object) => ok(KillSwitchStatus, { ...status, ...over });

  it("accepts the example, and no key rows", () => {
    expect(st({})).toBe(true);
    expect(st({ api_keys: [] })).toBe(true);
    expect(st({ org: { state: "on", since: T } })).toBe(true);
  });

  it("shows a tenant only whether the global switch is on, never why", () => {
    expect(st({ global: { state: "on" } })).toBe(true);
    expect(st({ global: { state: "on", reason: "ops" } })).toBe(false);
    expect(st({ global_reason: "ops" })).toBe(false);
    expect(st({ global: { state: "maybe" } })).toBe(false);
    expect(ok(KillSwitchStatus, without(status, "global"))).toBe(false);
  });

  it("is strict at every level and names no tenant", () => {
    expect(st({ org_id: ID })).toBe(false);
    expect(st({ org: { state: "off", since: null, reason: "x" } })).toBe(false);
    expect(st({ org: { state: "off", since: null, org_id: ID } })).toBe(false);
    const row = { api_key_id: ID, state: "on", since: T };
    expect(st({ api_keys: [{ ...row, reason: "x" }] })).toBe(false);
    expect(st({ api_keys: [{ ...row, org_id: ID2 }] })).toBe(false);
    expect(st({ api_keys: [row, { ...row, api_key_id: ID2 }] })).toBe(true);
  });

  it("gives an on switch a time, and answers in UTC", () => {
    expect(st({ org: { state: "on", since: null } })).toBe(false);
    expect(st({ org: { state: "off", since: T } })).toBe(true);
    expect(st({ org: { state: "on", since: "2026-12-10T17:00:00+07:00" } })).toBe(false);
    const row = { api_key_id: ID, state: "on" };
    expect(st({ api_keys: [{ ...row, since: "2026-12-10T17:00:00+07:00" }] })).toBe(false);
    expect(st({ api_keys: [{ ...row, since: null }] })).toBe(false);
    expect(st({ api_keys: [{ ...row, since: T, api_key_id: "x" }] })).toBe(false);
  });
});
