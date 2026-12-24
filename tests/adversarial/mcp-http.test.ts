import { expect, it, vi } from "vitest";
import { createHttpHandler, DEFAULT_RATE } from "../../packages/mcp-server/src/index.js";
import { describePg } from "../../packages/db/test/pg.js";
import { MockLevyrail, mockKey } from "../contract/mock/server.js";
import { useApiFixture } from "../critical/api-fixture.js";
import { delegatedWorld, proposeDelegated } from "../critical/delegated.js";

it("keeps concurrent MCP requests isolated by agent and exports only agent tools", async () => {
  const api = new MockLevyrail();
  const baseUrl = await api.start();
  try {
    const origin = "https://agent.example.test";
    const handler = createHttpHandler({ baseUrl, allowedOrigins: [origin], port: 0 });
    const [a, b] = [mockKey("agent", 1), mockKey("agent", 2)];
    const request = (method: string, params: unknown, key?: string, from = origin) =>
      handler(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: from,
            ...(key === undefined ? {} : { Authorization: `Bearer ${key}` }),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        }),
      );
    const call = async (name: string, args: unknown, key: string) => {
      const r = await request("tools/call", { name, arguments: args }, key);
      expect(r.status).toBe(200);
      return ((await r.json()) as { result: { isError?: boolean; content: { text: string }[] } })
        .result;
    };
    expect((await request("tools/list", {}, undefined)).status).toBe(401);
    expect((await request("tools/list", {}, "bad-format")).status).toBe(401);
    expect((await request("tools/list", {}, a, "https://other.example.test")).status).toBe(403);
    const listed = await request("tools/list", {}, a);
    expect(listed.status).toBe(200);
    const names = ((await listed.json()) as { result: { tools: { name: string }[] } }).result.tools;
    expect(names.map(({ name }) => name).sort()).toEqual([
      "check_budget",
      "get_action",
      "get_receipt",
      "get_verification",
      "list_actions",
      "propose_action",
      "report_result",
      "undo_action",
      "verify",
    ]);
    expect((await call("check_budget", {}, "lr_test_unknown_fixture")).isError).toBe(true);
    const proposed = await call(
      "propose_action",
      {
        type: "http.request",
        payload: { method: "POST", url: "https://api.example.test/order", summary: "fixture" },
        estimate: { amount_micros: "0", currency: "USD" },
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      },
      a,
    );
    const { action_id } = JSON.parse(proposed.content[0]?.text ?? "{}") as { action_id?: string };
    expect(action_id).toBeDefined();
    const [own, other] = await Promise.all([
      call("get_receipt", { action_id }, a),
      call("get_receipt", { action_id }, b),
    ]);
    expect(own.isError).toBeFalsy();
    expect(other.isError).toBe(true);
    expect(JSON.parse(other.content[0]?.text ?? "{}")).toMatchObject({
      code: "not_found",
      status: 404,
    });
  } finally {
    await api.stop();
  }
});

describePg("MCP with two real organizations on a shared address", () => {
  const fixture = useApiFixture();
  const tool = (
    mcp: ReturnType<typeof createHttpHandler>,
    key: string,
    name: string,
    args: unknown,
  ) =>
    mcp(
      new Request("https://mcp.example.test/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
      { remoteAddress: "192.0.2.10" },
    );
  const body = async (res: Response) => {
    expect(res.status).toBe(200);
    const { result } = (await res.json()) as {
      result: { isError?: boolean; content: [{ text: string }] };
    };
    return { isError: result.isError, payload: JSON.parse(result.content[0].text) as unknown };
  };

  it("scopes receipts by organization and a key refusal leaves the other key's quota intact", async () => {
    const f = fixture();
    await delegatedWorld(f);
    const ids = await Promise.all([
      proposeDelegated(f, "A", "receipt-a"),
      proposeDelegated(f, "B", "receipt-b"),
    ]);
    const keys = await Promise.all([
      f.key(f.A.org, ["receipts:read"], { userId: f.A.user }),
      f.key(f.B.org, ["receipts:read"], { userId: f.B.user }),
    ]);
    const apiFetch = vi.fn<typeof fetch>((input, init) =>
      Promise.resolve(f.app.fetch(new Request(input, init))),
    );
    vi.stubGlobal("fetch", apiFetch);
    try {
      const mcp = createHttpHandler(
        { baseUrl: "https://api.example.test", allowedOrigins: [], port: 0 },
        { rate: { ...DEFAULT_RATE, perKey: 2, perIp: 5, perIpAnonymous: 2 }, now: () => 10_000 },
      );
      const receipt = (key: string, id: string) => tool(mcp, key, "get_receipt", { action_id: id });
      expect(await body(await receipt(keys[0], ids[0]))).toMatchObject({ isError: undefined });
      expect(await body(await receipt(keys[0], ids[1]))).toMatchObject({
        isError: true,
        payload: { code: "not_found", status: 404 },
      });
      const forwarded = apiFetch.mock.calls.length;
      expect((await receipt(keys[0], ids[0])).status).toBe(429);
      expect(apiFetch).toHaveBeenCalledTimes(forwarded);
      expect(await body(await receipt(keys[1], ids[1]))).toMatchObject({ isError: undefined });
      expect(await body(await receipt(keys[1], ids[0]))).toMatchObject({
        isError: true,
        payload: { code: "not_found", status: 404 },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("report_result rejects a foreign action and invalid input, and stores a replay once", async () => {
    const f = fixture();
    await delegatedWorld(f);
    const a = await proposeDelegated(f, "A", "report-a");
    const b = await proposeDelegated(f, "B", "report-b");
    const apiFetch = vi.fn<typeof fetch>((input, init) =>
      Promise.resolve(f.app.fetch(new Request(input, init))),
    );
    vi.stubGlobal("fetch", apiFetch);
    try {
      const mcp = createHttpHandler({
        baseUrl: "https://api.example.test",
        allowedOrigins: [],
        port: 0,
      });
      const forA = { action_id: a, outcome: "succeeded", external_action_id: "fixture-a" };
      const forB = { action_id: b, outcome: "succeeded", external_action_id: "fixture-b" };
      const send = async (key: string, input: unknown) =>
        body(await tool(mcp, key, "report_result", input));
      expect(await send(f.keys.agentB, forA)).toMatchObject({
        isError: true,
        payload: { code: "not_found", status: 404, step: "token" },
      });
      expect(apiFetch).toHaveBeenCalledTimes(1);
      const invalid = await tool(mcp, f.keys.agentA, "report_result", {
        ...forA,
        outcome: "completed",
      });
      expect(invalid.status).toBe(200);
      const { result } = (await invalid.json()) as {
        result: { isError: boolean; content: [{ text: string }] };
      };
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/MCP error -32602/);
      expect(apiFetch).toHaveBeenCalledTimes(1);
      const first = await send(f.keys.agentA, forA);
      expect(first).toMatchObject({
        isError: undefined,
        payload: { action_id: a, execution_status: "SUCCEEDED", evidence_level: "self_reported" },
      });
      expect(await send(f.keys.agentA, forA)).toEqual(first);
      expect(await send(f.keys.agentB, forB)).toMatchObject({
        isError: undefined,
        payload: { action_id: b, execution_status: "SUCCEEDED" },
      });
      const { rows } = await f.pg.adminPool.query<{
        org_id: string;
        action_id: string;
        reports: number;
      }>(
        "select org_id, action_id, count(*)::int as reports from execution_reports group by org_id, action_id",
      );
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(
        expect.arrayContaining([
          { org_id: f.A.org, action_id: a, reports: 1 },
          { org_id: f.B.org, action_id: b, reports: 1 },
        ]),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("get_action and list_actions show each organization only its own, a sandbox key no live action, and a key without actions:read the API's 403", async () => {
    const f = fixture();
    await delegatedWorld(f);
    const a = await proposeDelegated(f, "A", "status-a");
    const b = await proposeDelegated(f, "B", "status-b");
    const read = ["actions:read"] as const;
    const keys = {
      a: await f.key(f.A.org, read, { agentId: f.A.agent }),
      b: await f.key(f.B.org, read, { agentId: f.B.agent }),
      sandboxA: await f.key(f.A.org, read, { agentId: f.A.agent, sandbox: true }),
      // the fixture's agent key has workflows:write and actions:write, not actions:read
      writeOnlyA: f.keys.agentA,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>((input, init) => Promise.resolve(f.app.fetch(new Request(input, init)))),
    );
    try {
      const mcp = createHttpHandler({
        baseUrl: "https://api.example.test",
        allowedOrigins: [],
        port: 0,
      });
      const texts: string[] = [];
      const run = async (key: string, name: string, args: unknown) => {
        const res = await tool(mcp, key, name, args);
        texts.push(await res.clone().text());
        return body(res);
      };
      const listed = async (key: string) => {
        const r = await run(key, "list_actions", {});
        expect(r.isError).toBeUndefined();
        return (r.payload as { data: { action_id: string }[] }).data.map((d) => d.action_id);
      };
      expect(await listed(keys.a)).toEqual([a]);
      expect(await listed(keys.b)).toEqual([b]);
      expect(await listed(keys.sandboxA)).toEqual([]);
      // the tool's approval_status reaches the API as authorization_status
      const filtered = async (status: string) =>
        (await run(keys.a, "list_actions", { approval_status: status })).payload;
      expect(await filtered("AUTHORIZED")).toMatchObject({ data: [{ action_id: a }] });
      expect(await filtered("PENDING")).toEqual({ data: [], next_cursor: null });
      expect(await run(keys.a, "get_action", { action_id: a })).toMatchObject({
        isError: undefined,
        payload: { action_id: a, sandbox: false, status: { authorization: "AUTHORIZED" } },
      });
      for (const [key, id] of [
        [keys.a, b],
        [keys.b, a],
        [keys.sandboxA, a],
      ] as const)
        expect(await run(key, "get_action", { action_id: id })).toMatchObject({
          isError: true,
          payload: { code: "not_found", status: 404 },
        });
      for (const [name, args] of [
        ["list_actions", {}],
        ["get_action", { action_id: a }],
      ] as const)
        expect(await run(keys.writeOnlyA, name, args)).toMatchObject({
          isError: true,
          payload: { code: "forbidden_scope", status: 403 },
        });
      for (const key of Object.values(keys)) for (const t of texts) expect(t).not.toContain(key);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
