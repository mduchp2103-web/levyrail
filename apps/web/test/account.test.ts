// @vitest-environment node
import { describe, expect, it } from "vitest";
import { ApiProblem, isDefiniteRefusal, type ApiClient } from "../src/api.js";
import { createFakeAccountApi } from "../src/fake-account.js";
import { AGENT_NAME, AGENT_NAME_PATTERN } from "../src/planned-account.js";
import { createAccountApi, listAllApiKeys } from "../src/planned-account.js";
import type { ApiKeyPage } from "../src/planned-account.js";
import { KEY_B, twoAccounts } from "./fixtures-account.js";
import { ORG_A, ORG_B, USER_A } from "./fixtures.js";

const is = (status: number, code: string) => ({ problem: { status, code } });
function asA(options?: { maxKeys?: number }) {
  const api = createFakeAccountApi(twoAccounts(), options);
  api.signInAs(ORG_A);
  return api;
}

describe("which failures say that a write was refused (hard rule 5)", () => {
  it("only a 4xx problem with its own code is a definite refusal", () => {
    const problem = (status: number, code: string) => new ApiProblem({ status, code });
    expect(isDefiniteRefusal(problem(409, "key_limit_reached"))).toBe(true);
    expect(isDefiniteRefusal(problem(400, "validation_failed"))).toBe(true);
    for (const unknown of [
      new TypeError("network"),
      problem(502, "unknown"),
      problem(503, "service_unavailable"),
      problem(200, "invalid_response"),
      problem(404, "unknown"), // a proxy's page, not the API's 404
    ])
      expect(isDefiniteRefusal(unknown)).toBe(false);
  });
});

describe("account client: paths of api-spec §4.6, §6.4, §6.5", () => {
  it("sends each operation to its path, with no tenant id anywhere", async () => {
    const calls: unknown[][] = [];
    const client: ApiClient = {
      resetScope: () => undefined,
      request: <T>(...call: unknown[]) => {
        calls.push(call);
        return Promise.resolve({} as T);
      },
    };
    const api = createAccountApi(client);
    await api.listApiKeys();
    await api.createApiKey({ kind: "agent", agent_name: "sample-agent" });
    await api.revokeApiKey("key/1");
    await api.getUsage();
    await api.getKillSwitch();
    await api.setKillSwitch({ scope: "org", state: "on", reason: "leaked key" });
    expect(calls).toEqual([
      ["GET", "/v1/api-keys?limit=100"],
      ["POST", "/v1/api-keys", { kind: "agent", agent_name: "sample-agent" }],
      ["POST", "/v1/api-keys/key%2F1/revoke"],
      ["GET", "/v1/usage"],
      ["GET", "/v1/kill-switch"],
      ["POST", "/v1/kill-switch", { scope: "org", state: "on", reason: "leaked key" }],
    ]);
    expect(JSON.stringify(calls)).not.toMatch(/org_id|client_id|user_id/);
  });
});

describe("fake account API: keys", () => {
  it("signed out is 401; each org lists only its own keys", async () => {
    const api = createFakeAccountApi(twoAccounts());
    await expect(api.listApiKeys()).rejects.toMatchObject(is(401, "unauthorized"));
    api.signInAs(ORG_A);
    expect((await api.listApiKeys()).data).toEqual([]);
    api.signInAs(ORG_B);
    expect((await api.listApiKeys()).data.map((k) => k.id)).toEqual([KEY_B]);
  });

  it("the secret is in the create answer only; scopes follow the kind", async () => {
    const api = asA();
    const agent = await api.createApiKey({ kind: "agent", agent_name: "sample-agent" });
    const human = await api.createApiKey({ kind: "human" });
    expect(agent.key.startsWith(`${agent.prefix}_`)).toBe(true);
    expect(agent.scopes).toEqual(["actions:write", "actions:read", "receipts:read"]);
    expect(human.scopes).toEqual([
      "actions:read",
      "receipts:read",
      "approvals:decide",
      "policies:write",
      "kill_switch:write",
    ]);
    expect(human.user).toEqual({ id: USER_A, display_name: "Anna" });
    expect(agent.scopes).not.toContain("approvals:decide");
    const listed = await api.listApiKeys();
    expect(listed.data.map((k) => k.id)).toEqual([agent.id, human.id]);
    expect(JSON.stringify(listed)).not.toContain(agent.key);
    expect(listed.data.some((k) => "key" in k)).toBe(false);
  });

  it("another org's key id is the generic 404, like an unknown id", async () => {
    const api = asA();
    for (const id of [KEY_B, "00000000-0000-4000-8000-00000000dead"])
      await expect(api.revokeApiKey(id)).rejects.toMatchObject(is(404, "not_found"));
    api.signInAs(ORG_B);
    expect((await api.listApiKeys()).data[0]?.revoked_at).toBeNull();
  });

  it("revoking repeats with the same answer; a revoked key no longer counts towards the limit", async () => {
    let clock = Date.parse("2026-12-01T10:00:00Z");
    const api = createFakeAccountApi(twoAccounts(), {
      maxKeys: 1,
      now: () => new Date((clock += 1000) - 1000), // every answer is one second later
    });
    api.signInAs(ORG_A);
    const first = await api.createApiKey({ kind: "human" });
    await expect(api.createApiKey({ kind: "human" })).rejects.toMatchObject(
      is(409, "key_limit_reached"),
    );
    const revoked = await api.revokeApiKey(first.id);
    expect(revoked.revoked_at).toMatch(/^2026-12-01T10:00:0\d\.000Z$/);
    expect(await api.revokeApiKey(first.id)).toEqual(revoked);
    expect((await api.createApiKey({ kind: "human" })).revoked_at).toBeNull();
    await expect(api.createApiKey({ kind: "agent", agent_name: "  " })).rejects.toMatchObject(
      is(400, "validation_failed"),
    );
  });
});

describe("fake account API: usage and kill switch", () => {
  it("usage is the signed-in org's count for the UTC day", async () => {
    const api = asA();
    expect(await api.getUsage()).toEqual({
      plan: "free",
      day: "2026-12-01",
      actions: { limit: 100, used: 3, remaining: 97, resets_at: "2026-12-02T00:00:00.000Z" },
    });
    api.signInAs(ORG_B);
    expect((await api.getUsage()).actions).toMatchObject({ used: 5, remaining: 0 });
  });

  it("the org switch is the latest row, and one org's switch is not the other's", async () => {
    const api = asA();
    expect(await api.getKillSwitch()).toEqual({
      org: { state: "off", since: null },
      api_keys: [],
      global: { state: "off" },
    });
    const on = await api.setKillSwitch({ scope: "org", state: "on", reason: "leaked key" });
    expect(on).toMatchObject({ scope: "org", api_key_id: null, state: "on", reason: "leaked key" });
    expect((await api.getKillSwitch()).org).toEqual({ state: "on", since: on.occurred_at });
    api.signInAs(ORG_B);
    expect((await api.getKillSwitch()).org.state).toBe("off");
    api.signInAs(ORG_A);
    await api.setKillSwitch({ scope: "org", state: "off", reason: "rotated" });
    expect((await api.getKillSwitch()).org.state).toBe("off");
  });

  it("a key switch needs a key of the org; a blank or over-long reason is refused", async () => {
    const api = asA();
    const request = { scope: "api_key", api_key_id: KEY_B, state: "on", reason: "stop" } as const;
    await expect(api.setKillSwitch(request)).rejects.toMatchObject(is(404, "not_found"));
    for (const reason of ["", "   ", "x".repeat(501)])
      await expect(api.setKillSwitch({ scope: "org", state: "on", reason })).rejects.toMatchObject(
        is(400, "validation_failed"),
      );
    expect((await api.getKillSwitch()).org.state).toBe("off");
    api.signInAs(ORG_B);
    await api.setKillSwitch(request);
    expect((await api.getKillSwitch()).api_keys).toEqual([
      { api_key_id: KEY_B, state: "on", since: "2026-12-01T10:00:00.000Z" },
    ]);
  });

  it("the global switch shows as on, with nothing else about it", async () => {
    const api = asA();
    api.setGlobalSwitch("on");
    expect((await api.getKillSwitch()).global).toEqual({ state: "on" });
  });
});

describe("the key list is paged and read to its end (api-spec §1.9; C7 review of #389)", () => {
  const key = (id: string) => ({
    id,
    prefix: `lr_test_${id.padStart(8, "0")}`,
    kind: "human" as const,
    scopes: [],
    created_at: "2026-12-01T00:00:00Z",
    revoked_at: null,
  });

  it("follows next_cursor over every page and sends the cursor as given", async () => {
    const api = createFakeAccountApi(twoAccounts(), { maxKeys: 9, pageSize: 2 });
    api.signInAs(ORG_A);
    const made = [];
    for (let i = 0; i < 5; i++) made.push((await api.createApiKey({ kind: "human" })).id);
    const first = await api.listApiKeys();
    expect([first.data.length, first.next_cursor]).toEqual([2, "2"]);
    expect((await listAllApiKeys(api)).map((k) => k.id)).toEqual(made);
    const calls: string[] = [];
    await createAccountApi({
      resetScope: () => undefined,
      request: <T>(_: string, path: string) => {
        calls.push(path);
        return Promise.resolve({ data: [], next_cursor: null } as T);
      },
    }).listApiKeys("a&b=c");
    expect(calls).toEqual(["/v1/api-keys?limit=100&cursor=a%26b%3Dc"]);
  });

  it("a list that never ends is an error, not a shortened list", async () => {
    let n = 0;
    const endless = {
      listApiKeys: () => Promise.resolve({ data: [], next_cursor: `c${String(n++)}` }),
    };
    await expect(listAllApiKeys(endless, 3)).rejects.toThrow("the key list did not end");
  });

  it("a key that appears on two pages is listed once", async () => {
    const pages = [
      { data: [key("1"), key("2")], next_cursor: "p2" },
      { data: [key("2"), key("3")], next_cursor: null },
    ];
    const api = {
      listApiKeys: () => Promise.resolve(pages.shift() ?? { data: [], next_cursor: null }),
    };
    expect((await listAllApiKeys(api)).map((k) => k.id)).toEqual(["1", "2", "3"]);
  });

  it("an answer without next_cursor ends the list after one request", async () => {
    let asked = 0;
    const api = {
      listApiKeys: () => {
        asked += 1;
        return Promise.resolve({ data: [key("1")] } as unknown as ApiKeyPage);
      },
    };
    expect(await listAllApiKeys(api)).toHaveLength(1);
    expect(asked).toBe(1);
  });

  it("the same cursor twice is an error at once, not twenty requests", async () => {
    let asked = 0;
    const api = {
      listApiKeys: () => {
        asked += 1;
        return Promise.resolve({ data: [], next_cursor: "same" });
      },
    };
    await expect(listAllApiKeys(api)).rejects.toThrow("the key list did not end");
    expect(asked).toBe(2);
  });

  it("the fake's secret has the shape of a real one (C3's KeySecret)", async () => {
    const api = createFakeAccountApi(twoAccounts());
    api.signInAs(ORG_A);
    const created = await api.createApiKey({ kind: "human" });
    expect(created.key).toMatch(/^lr_(live|test)_[0-9a-z]{8}_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
    expect(created.key.startsWith(created.prefix)).toBe(true);
  });
});

describe("agent name rule (C3 schemas, #312)", () => {
  it("an agent name the API would refuse is refused by the fake too", async () => {
    const api = asA();
    for (const agent_name of ["", " x", "a b", "-a", "a".repeat(64), "naïve"])
      await expect(api.createApiKey({ kind: "agent", agent_name })).rejects.toMatchObject(
        is(400, "validation_failed"),
      );
    expect((await api.createApiKey({ kind: "agent", agent_name: "sample-agent.v2_x" })).kind).toBe(
      "agent",
    );
  });

  it("the input pattern is valid where browsers compile it (v flag) and means the same as the rule", () => {
    const asBrowser = new RegExp(`^(?:${AGENT_NAME_PATTERN})$`, "v");
    const names = ["a", "sample-agent", "A.b_c-9", "a".repeat(63), "", "-a", "a b", "a".repeat(64)];
    for (const name of [...names, "naïve", "a/b"])
      expect(asBrowser.test(name)).toBe(AGENT_NAME.test(name));
    expect(asBrowser.test("sample-agent")).toBe(true);
    expect(asBrowser.test("-a")).toBe(false);
  });
});
