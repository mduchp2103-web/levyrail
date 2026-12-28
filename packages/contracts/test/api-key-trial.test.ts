import { describe, expect, it } from "vitest";
import { ApiKeyV1, CreateApiKeyRequest, CreateApiKeyResponse } from "../src/api/auth.js";

// ADR-005 §10 (finding F7-3): a trial agent key that expires 24 hours after it is made.
const T0 = "2026-12-29T10:00:00.000Z";
const T24 = "2026-12-30T10:00:00.000Z";
const agent = (over: Record<string, unknown> = {}) => ({
  id: "0a1b2c3d-0000-4000-8000-0000000000b1",
  prefix: "lr_test_abcd1234",
  created_at: T0,
  revoked_at: null,
  kind: "agent",
  agent_name: "install",
  scopes: ["actions:write", "actions:read", "receipts:read"],
  sandbox: false,
  ...over,
});
const human = (over: Record<string, unknown> = {}) => ({
  id: "0a1b2c3d-0000-4000-8000-0000000000b2",
  prefix: "lr_test_efgh5678",
  created_at: T0,
  revoked_at: null,
  kind: "human",
  user: { id: "0a1b2c3d-0000-4000-8000-0000000000c1", display_name: null },
  scopes: [
    "actions:read",
    "receipts:read",
    "approvals:decide",
    "policies:write",
    "kill_switch:write",
  ],
  ...over,
});
const req = (b: unknown) => CreateApiKeyRequest.safeParse(b).success;
const listed = (b: unknown) => ApiKeyV1.safeParse(b).success;

describe("POST /v1/api-keys trial (ADR-005 §10 item 1)", () => {
  it("an agent key may be a trial key", () => {
    expect(req({ kind: "agent", agent_name: "install", trial: true })).toBe(true);
  });
  it("a sandbox key may also be a trial key (ADR-014: the two are independent)", () => {
    expect(req({ kind: "agent", agent_name: "install", trial: true, sandbox: true })).toBe(true);
  });
  it("trial false is an ordinary key", () => {
    expect(req({ kind: "agent", agent_name: "install", trial: false })).toBe(true);
  });
  it.each([
    ["a human key", { kind: "human", trial: true }],
    ["a human key with false", { kind: "human", trial: false }],
    ["a string", { kind: "agent", agent_name: "install", trial: "true" }],
    ["null", { kind: "agent", agent_name: "install", trial: null }],
  ])("refuses trial on %s", (_why, b) => {
    expect(req(b)).toBe(false);
  });
});

describe("expires_at on a key (ADR-005 §10 items 2 and 6)", () => {
  it("a trial key lists its expiry", () => {
    expect(listed(agent({ expires_at: T24 }))).toBe(true);
  });
  it("an ordinary agent key and a human key have none", () => {
    expect(listed(agent({ expires_at: null }))).toBe(true);
    expect(listed(human({ expires_at: null }))).toBe(true);
  });
  it("a human key never expires", () => {
    expect(listed(human({ expires_at: T24 }))).toBe(false);
  });
  it("a sandbox trial key lists its expiry", () => {
    expect(listed(agent({ sandbox: true, expires_at: T24 }))).toBe(true);
  });
  it("an expiry comes after the key was made", () => {
    expect(listed(agent({ expires_at: T0 }))).toBe(false);
  });
  it("the created trial key carries its expiry with its secret", () => {
    const key = "lr_test_abcd1234_" + "A".repeat(42) + "A";
    expect(CreateApiKeyResponse.safeParse(agent({ expires_at: T24, key })).success).toBe(true);
  });
});
