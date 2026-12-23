// ADR-032 §3.2 (ADR-005 §2.9 amended): keys of both kinds gain `verifications:write`. A key keeps
// the scopes it was created with, so a key made before the change lists the older set. Either set
// is exact; a mix of their parts, a repeat or another kind's scope is refused.
import { describe, expect, it } from "vitest";
import { ApiKeyV1, CreateApiKeyResponse } from "../../packages/contracts/src/api/index.js";

const T = "2026-12-23T10:00:00.000Z";
const ID = "01900000-0000-7000-8000-000000000001";
const AGENT = ["actions:write", "actions:read", "receipts:read"];
const HUMAN = [
  "actions:read",
  "receipts:read",
  "approvals:decide",
  "policies:write",
  "kill_switch:write",
];
const V = "verifications:write";
const agentKey = {
  id: ID,
  prefix: "lr_live_ab12cd34",
  kind: "agent",
  agent_name: "sample-agent",
  scopes: [...AGENT, V],
  sandbox: false,
  created_at: T,
  revoked_at: null,
};
const humanKey = {
  id: ID,
  prefix: "lr_test_zzzzzzzz",
  kind: "human",
  user: { id: ID, display_name: null },
  scopes: [...HUMAN, V],
  created_at: T,
  revoked_at: null,
};
const ok = (v: unknown): boolean => ApiKeyV1.safeParse(v).success;

describe("verifications:write on API keys", () => {
  it("lists a key of either kind with the new set, in any order", () => {
    expect(ok(agentKey)).toBe(true);
    expect(ok(humanKey)).toBe(true);
    expect(ok({ ...agentKey, scopes: [V, ...AGENT].reverse() })).toBe(true);
    expect(ok({ ...humanKey, scopes: [V, ...HUMAN] })).toBe(true);
  });

  it("still lists a key created before, with the older set", () => {
    expect(ok({ ...agentKey, scopes: AGENT })).toBe(true);
    expect(ok({ ...humanKey, scopes: HUMAN })).toBe(true);
  });

  it("refuses a mix, a repeat, a missing scope or another kind's scope", () => {
    for (const scopes of [
      [V],
      [...AGENT.slice(1), V],
      [...AGENT, V, V],
      [...AGENT, V, "approvals:decide"],
      [...AGENT, "verifications:read"],
    ])
      expect(ok({ ...agentKey, scopes }), JSON.stringify(scopes)).toBe(false);
    for (const scopes of [
      [...HUMAN.slice(1), V],
      [...HUMAN, V, V],
      [...HUMAN, V, "actions:write"],
    ])
      expect(ok({ ...humanKey, scopes }), JSON.stringify(scopes)).toBe(false);
  });

  it("creates a key with the new set", () => {
    const key = `${agentKey.prefix}_${"A".repeat(43)}`;
    expect(CreateApiKeyResponse.safeParse({ ...agentKey, key }).success).toBe(true);
    const hkey = `${humanKey.prefix}_${"A".repeat(43)}`;
    expect(CreateApiKeyResponse.safeParse({ ...humanKey, key: hkey }).success).toBe(true);
    expect(
      CreateApiKeyResponse.safeParse({ ...agentKey, scopes: [...HUMAN, V], key }).success,
    ).toBe(false);
  });
});
